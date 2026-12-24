import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";
import { startStubIdp } from "./harness/stub-idp.ts";
import { startStubGateway, type StubGateway } from "./harness/stub-gateway.ts";

let gw: StubGateway | undefined;
let root: string | undefined;
afterEach(async () => {
  await gw?.close();
  if (root) await rm(root, { recursive: true, force: true });
  gw = root = undefined;
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** Starts the server process; resolves with its exit code, or "listening" (and stops it) once it is up. */
async function startServer(env: Record<string, string>, files: Record<string, string> = {}): Promise<{ result: number | null | "listening"; stdout: string; stderr: string }> {
  root = await mkdtemp(path.join(os.tmpdir(), "evals-startup-"));
  await mkdir(path.join(root, "content/scenarios"), { recursive: true });
  await mkdir(path.join(root, "content/prompts"), { recursive: true });
  for (const [f, c] of Object.entries(files)) await writeFile(path.join(root, f), c);
  const child = spawn(process.execPath, ["--import", pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href, path.resolve("src/server/main.ts")], {
    cwd: root, // no .env here
    env: { PATH: process.env.PATH, STORE: `file://${root}`, PORT: String(await freePort()), ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const result = await new Promise<number | null | "listening">((resolve) => {
    child.stdout.on("data", (d) => {
      stdout += d;
      if (stdout.includes("evals listening")) {
        child.kill();
        resolve("listening");
      }
    });
    child.on("close", (code) => resolve(code));
  });
  return { result, stdout, stderr };
}

describe("server startup", () => {
  it("checks the gateway and its default models, then listens", async () => {
    gw = await startStubGateway();
    gw.models = ["sim-model", "judge-model"];
    const r = await startServer({ GATEWAY_BASE_URL: gw.baseUrl, SIMULATOR_MODEL: "sim-model", JUDGE_MODEL: "judge-model" });
    assert.equal(r.result, "listening", r.stderr);
    assert.match(r.stdout, /gateway ok: .* offers 2 models/);
  });

  it("exits 1 when the gateway does not answer /v1/models", async () => {
    gw = await startStubGateway();
    gw.modelsStatus = 404;
    const r = await startServer({ GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(r.result, 1);
    assert.match(r.stderr, /no \/v1\/models route/);
  });

  it("exits 1 naming the setting when a default model is not offered", async () => {
    gw = await startStubGateway();
    gw.models = ["sim-model"];
    const r = await startServer({ GATEWAY_BASE_URL: gw.baseUrl, SIMULATOR_MODEL: "sim-model", JUDGE_MODEL: "gone-model" });
    assert.equal(r.result, 1);
    assert.match(r.stderr, /does not offer "gone-model" \(JUDGE_MODEL\)/);
  });

  it("prints control characters in a file name as escapes", async () => {
    const r = await startServer({}, { "content/prompts/a\u001b[2Jb.md": "x" });
    assert.equal(r.result, "listening", r.stderr);
    assert.ok(!r.stderr.includes("\u001b"));
    assert.match(r.stderr, /a\\u001b\[2Jb\.md/);
  });

  it("starts with a warning when GATEWAY_BASE_URL is unset", async () => {
    const r = await startServer({});
    assert.equal(r.result, "listening", r.stderr);
    assert.match(r.stderr, /GATEWAY_BASE_URL is not set/);
  });

  it("auth mode runs OIDC discovery, then listens", async () => {
    const idp = await startStubIdp();
    try {
      const r = await startServer({ OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: "evals-test", OIDC_CLIENT_SECRET: "test-secret", APP_URL: "http://127.0.0.1:3000", OIDC_REQUIRED_ROLE: "evals-user" });
      assert.equal(r.result, "listening", r.stderr);
      assert.match(r.stdout, /oidc ok: /);
    } finally {
      await idp.close();
    }
  });

  it("exits 1 when OIDC discovery fails", async () => {
    const port = await freePort();
    const r = await startServer({ OIDC_ISSUER: `http://127.0.0.1:${port}`, OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s", APP_URL: "http://127.0.0.1:3000", OIDC_REQUIRED_ROLE: "r" });
    assert.equal(r.result, 1);
    assert.match(r.stderr, /OIDC discovery failed/);
  });

  it("exits 1 naming the missing setting when auth mode lacks one", async () => {
    const r = await startServer({ OIDC_ISSUER: "https://idp.example", OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s", APP_URL: "https://evals.example" });
    assert.equal(r.result, 1);
    assert.match(r.stderr, /OIDC_REQUIRED_ROLE/);
  });

  it("reports a flat prompt file left over from before prompt families, and still starts", async () => {
    const r = await startServer({}, { "content/prompts/old.md": "You are old." });
    assert.equal(r.result, "listening", r.stderr);
    assert.match(r.stderr, /warning: content\/prompts\/old\.md: not in a family folder; run migrate-prompts/);
  });
});
