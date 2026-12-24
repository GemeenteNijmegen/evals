import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";
import { startStubGateway, type StubGateway } from "./harness/stub-gateway.ts";

const scenarioYaml = `id: a
title: Scenario a
category: support
systemPrompt: assistant
user:
  persona: A customer.
  goal: Get help.
  opening: ["Hello, I need help."]
  maxTurns: 1
rubric:
  - { id: polite, criterion: The assistant is polite., critical: false }
  - { id: accurate, criterion: The assistant is accurate., critical: true }
`;
const judgeJson = JSON.stringify({
  verdicts: [
    { id: "polite", verdict: "pass", reason: "ok" },
    { id: "accurate", verdict: "fail", reason: "no" },
  ],
});

let gw: StubGateway | undefined;

/** A stub gateway whose /v1/models lists the three aliases the CLI tests use, so the startup check passes. */
async function startGateway(): Promise<StubGateway> {
  const g = await startStubGateway();
  g.models = ["test-model", "sim-model", "judge-model"];
  return g;
}
let root: string | undefined;
afterEach(async () => {
  await gw?.close();
  if (root) await rm(root, { recursive: true, force: true });
  gw = root = undefined;
});

async function runCli(args: string[], env: Record<string, string> = {}, opts: { flatPrompts?: boolean; reuseRoot?: boolean; keepRoot?: boolean; extraFiles?: Record<string, string> } = {}) {
  if (!opts.reuseRoot) {
    root = await mkdtemp(path.join(os.tmpdir(), "evals-cli-"));
    await mkdir(path.join(root, "content/scenarios"), { recursive: true });
    await mkdir(path.join(root, opts.flatPrompts ? "content/prompts" : "content/prompts/assistant"), { recursive: true });
    await writeFile(path.join(root, "content/scenarios/a.yaml"), scenarioYaml);
    for (const [f, c] of Object.entries(opts.extraFiles ?? {})) {
      await mkdir(path.dirname(path.join(root, f)), { recursive: true });
      await writeFile(path.join(root, f), c);
    }
  }
  if (!root) throw new Error("reuseRoot needs an earlier call");
  if (opts.reuseRoot) {
    // keep the content as the previous call left it
  } else if (opts.flatPrompts) {
    await writeFile(path.join(root, "content/prompts/assistant.md"), "You are the assistant.");
    await writeFile(path.join(root, "content/prompts/assistant-short.md"), "Be terse.");
  } else {
    await writeFile(path.join(root, "content/prompts/assistant/prompt.yaml"), "title: Assistant\ncategory: support\ncurrent: v1\n");
    await writeFile(path.join(root, "content/prompts/assistant/v1.md"), "You are the assistant.");
    await writeFile(path.join(root, "content/prompts/assistant/short.md"), "Be terse.");
  }
  const child = spawn(process.execPath, ["--import", pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href, path.resolve("src/cli/eval.ts"), ...args], {
    cwd: root, // no .env here
    env: {
      PATH: process.env.PATH,
      STORE: `file://${root}`,
      SIMULATOR_MODEL: "sim-model",
      JUDGE_MODEL: "judge-model",
      GATEWAY_RETRY_BASE_DELAY_MS: "1",
      GATEWAY_RETRY_MAX_DELAY_MS: "5",
      ...env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  return { code, stdout, stderr };
}

describe("eval CLI", () => {
  it("exits 1 with a clear message when STORE is not usable", async () => {
    const r = await runCli(["--model", "test-model"], { STORE: "ftp://nowhere" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /STORE/);
  });

  it("runs to completion against the stub gateway and prints progress and a summary", async () => {
    gw = await startGateway();
    gw.fallback("test-model", "Happy to help.");
    gw.fallback("judge-model", judgeJson);
    const r = await runCli(["--model", "test-model", "--samples", "2", "--label", "cli run"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Run [0-9a-z]{26} started: 2 conversations/);
    assert.match(r.stdout, /done\s+a#\d \[1\/2/);
    assert.match(r.stdout, /done\s+a#\d \[2\/2/);
    assert.match(r.stdout, /conversations: 2 done, 0 errored/);
    assert.match(r.stdout, /polite: 2\/2/);
    assert.match(r.stdout, /accurate: 0\/2/);
    assert.match(r.stdout, /Run id: [0-9a-z]{26}/);
  });

  it("prints control characters from the gateway as escapes", async () => {
    gw = await startGateway();
    gw.models = ["ok", "evil\u001b[2Jmodel"];
    const r = await runCli(["--list-models"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!r.stdout.includes("\u001b"));
    assert.match(r.stdout, /evil\\u001b\[2Jmodel/);
  });

  it("plays in-process whatever QUEUE says (it waits for the run itself; an SQS queue would leave it to a worker)", async () => {
    gw = await startGateway();
    gw.fallback("test-model", "Happy to help.");
    gw.fallback("judge-model", judgeJson);
    const r = await runCli(["--model", "test-model"], { GATEWAY_BASE_URL: gw.baseUrl, QUEUE: "sqs://http://127.0.0.1:1/000000000000/evals-work" });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /conversations: 1 done, 0 errored/);
  });

  it("fails fast, before creating a run, when the gateway is unreachable or lacks a model", async () => {
    gw = await startGateway();
    const missing = await runCli(["--model", "nope-model"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /does not offer "nope-model" \(--model\)/);
    const judge = await runCli(["--model", "test-model", "--judge-model", "other-judge"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(judge.code, 1);
    assert.match(judge.stderr, /"other-judge" \(--judge-model\)/);
    gw.modelsStatus = 401;
    const auth = await runCli(["--model", "test-model"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(auth.code, 1);
    assert.match(auth.stderr, /check GATEWAY_API_KEY/);
    assert.equal(gw.requests.length, 0, "no chat calls");
    const down = await runCli(["--model", "test-model"], { GATEWAY_BASE_URL: "http://127.0.0.1:1" });
    assert.equal(down.code, 1);
    assert.match(down.stderr, /not available.*check GATEWAY_BASE_URL/);
  });

  it("exits 0 and lists errored conversations", async () => {
    gw = await startGateway();
    gw.fallback("test-model", { status: 400 });
    gw.fallback("judge-model", judgeJson);
    const r = await runCli(["--model", "test-model"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /ERRORED a#0/);
    assert.match(r.stdout, /0 done, 1 errored/);
  });

  it("prints usage and field errors and exits non-zero on invalid arguments", async () => {
    const r = await runCli(["--samples", "0", "--params", "[1]"]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Usage: npm run eval/);
    assert.match(r.stderr, /model: required/);
    assert.match(r.stderr, /samples: must be a positive integer/);
    assert.match(r.stderr, /params: must be a JSON object/);
  });

  it("rejects unknown flags and exits non-zero on missing config", async () => {
    const bad = await runCli(["--bogus"]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /Usage:/);
    const noCfg = await runCli(["--model", "test-model"]);
    assert.notEqual(noCfg.code, 0);
    assert.match(noCfg.stderr, /GATEWAY_BASE_URL/);
  });

  it("refuses to start when OIDC_ISSUER is set: its writes would be unattributed", async () => {
    for (const args of [["--model", "test-model"], ["--list-models"], ["migrate-prompts"]]) {
      const r = await runCli(args, { OIDC_ISSUER: "https://idp.example/realm", OIDC_CLIENT_ID: "evals", OIDC_CLIENT_SECRET: "s", APP_URL: "https://evals.example", OIDC_REQUIRED_ROLE: "evals-user", GATEWAY_BASE_URL: "http://127.0.0.1:1" });
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.stderr, /OIDC_ISSUER/);
      assert.match(r.stderr, /CLI/);
    }
  });

  it("tests a prompt version: the model gets that version and the judge the current one", async () => {
    gw = await startGateway();
    gw.fallback("test-model", "Happy to help.");
    gw.fallback("judge-model", judgeJson);
    const r = await runCli(["--model", "test-model", "--prompt", "assistant/short", "--label", "v"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Run [0-9a-z]{26} started: 1 conversations/);
    assert.equal(gw.requestsFor("test-model")[0]!.messages[0]!.content, "Be terse.");
    assert.ok(gw.requestsFor("judge-model")[0]!.messages[1]!.content.includes("You are the assistant."));
  });

  it("--compare-version starts both runs, follows both and prints both ids", async () => {
    gw = await startGateway();
    gw.fallback("test-model", "Happy to help.");
    gw.fallback("judge-model", judgeJson);
    const r = await runCli(["--model", "test-model", "--prompt", "assistant/short", "--compare-version", "v1", "--label", "pair"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Run [0-9a-z]{26} started: 1 conversations \(comparison\)/);
    assert.match(r.stdout, /Run [0-9a-z]{26} started: 1 conversations \(tested\)/);
    assert.match(r.stdout, /Run [0-9a-z]{26}: pair\n  prompt: assistant\/v1\n/);
    assert.match(r.stdout, /Run [0-9a-z]{26}: pair\n  prompt: assistant\/short\n/);
    assert.match(r.stdout, /Run id: [0-9a-z]{26}/);
    assert.match(r.stdout, /Run id: [0-9a-z]{26}/);
    const played = gw.requestsFor("test-model").map((x) => x.messages[0]!.content).sort();
    assert.deepEqual(played, ["Be terse.", "You are the assistant."]);
  });

  it("rejects a malformed --prompt, --compare-version without --prompt, and the old flags, before touching the gateway", async () => {
    for (const bad of ["assistant", "a/b/c", "/b", "a/"]) {
      const r = await runCli(["--model", "m", "--prompt", bad]);
      assert.equal(r.code, 2, bad);
      assert.match(r.stderr, /Usage:/);
      assert.match(r.stderr, /prompt: must be <family>\/<version>/);
    }
    const old = await runCli(["--model", "m", "--prompt", "assistant=short"]);
    assert.equal(old.code, 2);
    assert.match(old.stderr, /prompt: .*--prompt <family>\/<version>/);
    const w = await runCli(["--model", "m", "--with-baseline"]);
    assert.equal(w.code, 2);
    assert.match(w.stderr, /with-baseline: removed; use --compare-version/);
    const c = await runCli(["--model", "m", "--compare-version", "v1"]);
    assert.equal(c.code, 2);
    assert.match(c.stderr, /compare-version: requires --prompt/);
  });

  it("applies the engine's validation: unknown version, the current version, and --compare-version with --baseline", async () => {
    gw = await startGateway();
    const unknown = await runCli(["--model", "test-model", "--prompt", "assistant/nope"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /prompt: version "nope" does not exist in prompt family "assistant"/);
    const current = await runCli(["--model", "test-model", "--prompt", "assistant/v1"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(current.code, 2);
    assert.match(current.stderr, /prompt: version "v1" is the current version/);
    const both = await runCli(["--model", "test-model", "--prompt", "assistant/short", "--compare-version", "v1", "--baseline", "00000000000000000000000000"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.equal(both.code, 2);
    assert.match(both.stderr, /compareVersion: cannot be combined with baselineRunId/);
    const same = await runCli(["--model", "test-model", "--prompt", "assistant/short", "--compare-version", "short"], { GATEWAY_BASE_URL: gw.baseUrl });
    assert.match(same.stderr, /compareVersion: must differ/);
  });

  describe("migrate-prompts", () => {
    it("moves flat prompt files into families, writes manifests, prints every move, and is a no-op the second time", async () => {
      // Flat files: assistant.md and assistant-short.md (the fixture also creates no family folder in this mode).
      const first = await runCli(["migrate-prompts"], {}, { flatPrompts: true });
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stdout, /prompts\/assistant\.md -> prompts\/assistant\/v1\.md/);
      assert.match(first.stdout, /prompts\/assistant-short\.md -> prompts\/assistant-short\/v1\.md/);
      const dir = path.join(root!, "content/prompts");
      assert.deepEqual((await readdir(dir)).sort(), ["assistant", "assistant-short"]);
      assert.equal(await readFile(path.join(dir, "assistant/v1.md"), "utf8"), "You are the assistant.");
      assert.equal(await readFile(path.join(dir, "assistant-short/v1.md"), "utf8"), "Be terse.");
      assert.match(await readFile(path.join(dir, "assistant/prompt.yaml"), "utf8"), /title: assistant\ncategory: uncategorised\ncurrent: v1/);

      const second = await runCli(["migrate-prompts"], {}, { reuseRoot: true });
      assert.equal(second.code, 0, second.stderr);
      assert.match(second.stdout, /nothing to migrate/i);
      assert.doesNotMatch(second.stdout, / -> /);
    });

    it("leaves a flat file alone and says so when a family with that id already exists", async () => {
      const r = await runCli(["migrate-prompts"], {}, { flatPrompts: true, extraFiles: { "content/prompts/assistant/v1.md": "kept" } });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /skipped prompts\/assistant\.md: prompts\/assistant already exists/);
      assert.match(r.stdout, /prompts\/assistant-short\.md -> prompts\/assistant-short\/v1\.md/);
    });
  });
});
