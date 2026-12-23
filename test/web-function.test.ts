import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";
import { parseHttpEndpoint } from "../src/server/startup.ts";

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** Starts the Web Function entry as a process. Resolves with its exit code, or with what the app answered once it listens. */
async function startEntry(env: Record<string, string>, port?: number) {
  root = await mkdtemp(path.join(os.tmpdir(), "evals-webfn-"));
  await mkdir(path.join(root, "content/scenarios"), { recursive: true });
  const child = spawn(process.execPath, ["--import", pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href, path.resolve("src/server/web-function.ts")], {
    cwd: root,
    env: { PATH: process.env.PATH, STORE: `file://${root}`, ...env },
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const result = await new Promise<{ code: number | null } | { scenarios: unknown; otherHostStatus: number }>((resolve) => {
    child.stdout.on("data", async (d) => {
      stdout += d;
      if (!stdout.includes("evals listening")) return;
      const url = `http://127.0.0.1:${port}`;
      const res = await fetch(`${url}/api/scenarios`);
      // A Web Function is reached under the function URL's own hostname: the loopback Host guard is off.
      const other = await new Promise<number>((r) => {
        const req = net.connect(port!, "127.0.0.1", () => req.write("GET /api/scenarios HTTP/1.1\r\nHost: abc.lambda-url.eu-west-1.on.aws\r\nConnection: close\r\n\r\n"));
        let data = "";
        req.on("data", (c) => (data += c));
        req.on("close", () => r(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
      });
      child.kill();
      resolve({ scenarios: await res.json(), otherHostStatus: other });
    });
    child.on("close", (code) => resolve({ code }));
  });
  return { result, stdout, stderr };
}

const QUEUE = "sqs://http://127.0.0.1:1/000000000000/evals-work"; // never contacted: nothing is enqueued

describe("Lambda Web Function entry", () => {
  it("listens on AWS_LAMBDA_HTTP_ENDPOINT and serves the app, whatever the Host header", async () => {
    const port = await freePort();
    const r = await startEntry({ AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`, ALLOW_UNAUTHENTICATED: "true", QUEUE }, port);
    assert.ok("scenarios" in r.result, r.stderr);
    assert.ok(Array.isArray((r.result.scenarios as { scenarios: unknown[] }).scenarios)); // the empty store was seeded with the examples
    assert.equal(r.result.otherHostStatus, 200);
  });

  it("refuses to start without OIDC_ISSUER or ALLOW_UNAUTHENTICATED=true", async () => {
    const port = await freePort();
    const r = await startEntry({ AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`, QUEUE }, port);
    assert.deepEqual(r.result, { code: 1 });
    assert.match(r.stderr, /OIDC_ISSUER/);
    assert.match(r.stderr, /ALLOW_UNAUTHENTICATED=true/);
  });

  it("refuses to start unless QUEUE is sqs:// (an in-process queue would play after the response)", async () => {
    const port = await freePort();
    for (const env of [{}, { QUEUE: "in-process" }] as Record<string, string>[]) {
      const r = await startEntry({ AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`, ALLOW_UNAUTHENTICATED: "true", ...env }, port);
      assert.deepEqual(r.result, { code: 1 });
      assert.match(r.stderr, /QUEUE=sqs:\/\//);
    }
  });

  it("refuses to start without AWS_LAMBDA_HTTP_ENDPOINT", async () => {
    const r = await startEntry({ ALLOW_UNAUTHENTICATED: "true", QUEUE });
    assert.deepEqual(r.result, { code: 1 });
    assert.match(r.stderr, /AWS_LAMBDA_HTTP_ENDPOINT/);
  });
});

describe("parseHttpEndpoint", () => {
  it("reads host:port, a URL, or a bare port", () => {
    assert.deepEqual(parseHttpEndpoint("127.0.0.1:8080"), { host: "127.0.0.1", port: 8080 });
    assert.deepEqual(parseHttpEndpoint("http://0.0.0.0:9001"), { host: "0.0.0.0", port: 9001 });
    assert.deepEqual(parseHttpEndpoint("[::1]:8080"), { host: "::1", port: 8080 });
    assert.deepEqual(parseHttpEndpoint("8080"), { host: "0.0.0.0", port: 8080 });
  });
  it("rejects anything else", () => {
    assert.throws(() => parseHttpEndpoint("nonsense"), /AWS_LAMBDA_HTTP_ENDPOINT/);
    assert.throws(() => parseHttpEndpoint("host:0"), /AWS_LAMBDA_HTTP_ENDPOINT/);
  });
});
