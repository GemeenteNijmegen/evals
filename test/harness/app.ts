import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { AppConfig, OidcConfig } from "../../src/core/config.ts";
import { storeFromUrl } from "../../src/blob/from-url.ts";
import type { BlobStore } from "../../src/blob/store.ts";
import { createApp } from "../../src/server/app.ts";
import { discoverOidc } from "../../src/server/oidc.ts";
import { Browser } from "./browser.ts";
import { startStubGateway, type StubGateway } from "./stub-gateway.ts";
import { startStubIdp, type StubIdp } from "./stub-idp.ts";

/**
 * Seam 1 harness: the real Express app, in-process, on an ephemeral port, with
 * temp store, a temp DB path and a stub gateway.
 *
 *   const t = await startTestApp({
 *     scenarios: { "a.yaml": "id: a\n..." },   // files written into the temp scenarios dir
 *     prompts:   { "p.md": "You are..." },        // family p with a single version v1 (current)
 *                { "p/short.md": "Be terse." },     // another version of family p (a default manifest is written if p has none)
 *                { "p/prompt.yaml": "title: ..." }, // an explicit manifest
 *   });
 *   const { status, body } = await t.api("GET", "/api/scenarios");  // JSON in/out
 *   Gateway retries back off ~1ms in tests; override via the gatewayTuning option.
 *   t.gateway                                // StubGateway: script replies, inspect requests
 *   t.writeScenario("b.yaml", text)          // change files after boot
 *   const t2 = await t.restart();            // new app instance over the same store
 *   await t.close();                         // stops app + gateway, removes temp dirs (close the latest instance after restart)
 *
 * Models: "test-model" (under test), "sim-model" (simulator), "judge-model" (judge)
 * are configured as the simulator/judge aliases; script them via t.gateway.script(alias, ...).
 * Tests must assert only through t.api / HTTP responses.
 *
 * Auth mode: `startTestApp({ oidc: {} })` also starts a stub OIDC provider (`t.idp`, see stub-idp.ts) and runs the app
 * in auth mode against it (`oidc` overrides individual OidcConfig settings). `APP_URL` is the app's own address, set
 * once it listens. `t.api` is anonymous then; drive logins with a `Browser` (browser.ts), or `t.signIn()` for a
 * Browser that has completed the login flow as the IdP's current user.
 */
export interface TestApp {
  baseUrl: string;
  gateway: StubGateway;
  /** The stub OIDC provider; present in auth mode only. */
  idp?: StubIdp;
  config: AppConfig;
  /** Folders of the filesystem store holding the content files (for tests that look at or change files directly). */
  content: string;
  scenariosDir: string;
  promptsDir: string;
  /** `headers` are extra request headers (e.g. If-Match); the result carries the response headers. */
  api(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any; headers: Headers }>;
  /** Polls GET /api/runs/:id until the run is `done`; returns the run detail. */
  waitForRun(id: string, timeoutMs?: number): Promise<any>;
  writeScenario(file: string, content: string): Promise<void>;
  writePrompt(file: string, content: string): Promise<void>;
  /** Boot another app instance over the same temp dirs, DB path and gateway. */
  /** The blob store the app runs on (after `wrapStore`), for tests that look at or edit stored documents. */
  store: BlobStore;
  /** Auth mode: a Browser signed in through the full login flow as the IdP's current user. */
  signIn(): Promise<Browser>;
  restart(): Promise<TestApp>;
  close(): Promise<void>;
}


export interface TestAppOptions {
  /** Wraps the filesystem store the app runs on (fault injection, call counting). */
  wrapStore?: (store: BlobStore) => BlobStore;
  scenarios?: Record<string, string>;
  prompts?: Record<string, string>;
  config?: Partial<AppConfig>;
  /** Run in auth mode against a stub OIDC provider; these override the default OIDC settings. */
  oidc?: Partial<OidcConfig>;
  /** Overrides for the client's retry/timeout knobs (default: ~1 ms backoff, 50 ms cap, default timeout). */
  gatewayTuning?: { timeoutMs?: number; retryBaseDelayMs?: number; retryMaxDelayMs?: number };
}

export async function startTestApp(opts: TestAppOptions = {}): Promise<TestApp> {
  const root = await mkdtemp(path.join(os.tmpdir(), "evals-test-"));
  const gateway = await startStubGateway();
  const config: AppConfig = {
    port: 0,
    host: "127.0.0.1",
    allowUnauthenticated: false,
    store: `file://${path.join(root, "store")}`,
    webDir: path.resolve("web"),
    gateway: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
    simulator: { model: "sim-model", params: {} },
    judge: { model: "judge-model", params: {} },
    concurrency: 2,
    ...opts.config,
  };
  // Fast backoff by default; tests may override individual gateway knobs (e.g. timeoutMs).
  config.gateway = { retryBaseDelayMs: 1, retryMaxDelayMs: 50, ...config.gateway, ...opts.gatewayTuning };
  let idp: StubIdp | undefined;
  if (opts.oidc) {
    idp = await startStubIdp();
    config.oidc = { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, appUrl: PENDING_URL, requiredRole: "evals-user", rolesClaim: "roles", nameClaim: "name", sessionTtlHours: 8, logout: "local", ...opts.oidc };
  }
  const { scenariosDir, promptsDir } = contentDirs(root);
  await mkdir(scenariosDir, { recursive: true });
  await mkdir(promptsDir, { recursive: true });
  for (const [f, c] of Object.entries(opts.scenarios ?? {})) await writeFile(path.join(scenariosDir, f), c);
  for (const [f, c] of Object.entries(opts.prompts ?? {})) await writePromptFile(promptsDir, f, c);
  return boot(config, gateway, root, opts.wrapStore, idp);
}

/** Where the filesystem store keeps scenarios and prompts (`content/` under the store root). */
function contentDirs(root: string) {
  const content = path.join(root, "store", "content");
  return { content, scenariosDir: path.join(content, "scenarios"), promptsDir: path.join(content, "prompts") };
}

/** `p.md` is version v1 of family p; `fam/x.md` is version x of family fam. A missing manifest is written (current: v1). */
async function writePromptFile(promptsDir: string, file: string, content: string): Promise<void> {
  const rel = file.includes("/") ? file : `${file.replace(/\.md$/, "")}/v1.md`;
  const family = rel.split("/")[0]!;
  await mkdir(path.join(promptsDir, family), { recursive: true });
  await writeFile(path.join(promptsDir, rel), content);
  const manifest = path.join(promptsDir, family, "prompt.yaml");
  const exists = await access(manifest).then(() => true, () => false);
  if (!exists) await writeFile(manifest, `title: ${family}\ncategory: uncategorised\ncurrent: v1\n`);
}

const PENDING_URL = "http://127.0.0.1:0";

async function boot(config: AppConfig, gateway: StubGateway, root: string, wrapStore: (s: BlobStore) => BlobStore = (s) => s, idp?: StubIdp): Promise<TestApp> {
  const store = wrapStore(storeFromUrl(config.store));
  const app = createApp(config, { store, oidc: config.oidc && (await discoverOidc(config.oidc)) });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The app's public URL is only known now; the app reads `config.oidc.appUrl` per request.
  if (config.oidc) config.oidc.appUrl = baseUrl;
  const stop = async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await app.shutdown();
  };


  const self: TestApp = {
    baseUrl,
    gateway,
    idp,
    config,
    store,
    async signIn() {
      const b = new Browser();
      await b.get(`${baseUrl}/auth/login`);
      return b;
    },
    async api(method, p, body, extra = {}) {
      // A content save needs `If-Match` (the web client always sends it). Tests that are not about that header get the
      // current ETag fetched for them; `x-test-no-if-match` sends the save bare, `if-match` explicitly overrides.
      const { "x-test-no-if-match": bare, ...sent } = extra;
      if (bare === undefined && !("if-match" in sent)) {
        const family = /^(\/api\/prompts\/[^/]+)(\/current|\/versions)?$/.exec(p);
        const etagOf = (method === "PUT" && /^\/api\/(scenarios|prompts)\/[^/]+(\/versions\/[^/]+)?$/.test(p) && !p.endsWith("/current") ? p : undefined) ?? (family && (family[2] === "/current" || (method === "POST" && family[2] === "/versions")) ? family[1] : undefined);
        if (etagOf) sent["if-match"] = (await fetch(baseUrl + etagOf)).headers.get("etag") ?? '"none"';
      }
      const res = await fetch(baseUrl + p, {
        method,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...sent },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {}
      return { status: res.status, body: parsed, headers: res.headers };
    },
    async waitForRun(id, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const { body } = await self.api("GET", `/api/runs/${id}`);
        if (body.status === "done") return body;
        if (Date.now() > deadline) throw new Error(`run ${id} did not finish: ${JSON.stringify(body.progress)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    ...contentDirs(root),
    writeScenario: (f, c) => writeFile(path.join(contentDirs(root).scenariosDir, f), c),
    writePrompt: (f, c) => writePromptFile(contentDirs(root).promptsDir, f, c),
    restart: async () => {
      await stop();
      return boot(config, gateway, root, wrapStore, idp);
    },
    async close() {
      await stop();
      await idp?.close();
      await gateway.close();
      await rm(root, { recursive: true, force: true });
    },
  };
  return self;
}
