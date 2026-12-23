import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { BlobStore } from "../src/blob/store.ts";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp, type TestAppOptions } from "./harness/app.ts";

const scenario = (id: string, category = "support", over: Record<string, unknown> = {}) => ({
  id,
  title: `Scenario ${id}`,
  category,
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello, I need help."], maxTurns: 1 },
  rubric: [
    { id: "polite", criterion: "The assistant is polite.", critical: false },
    { id: "accurate", criterion: "The assistant is accurate.", critical: true },
  ],
  ...over,
});

const judgeJson = (polite = "pass", accurate = "pass") =>
  JSON.stringify({
    verdicts: [
      { id: "polite", verdict: polite, reason: `polite: ${polite}` },
      { id: "accurate", verdict: accurate, reason: `accurate: ${accurate}` },
    ],
  });

const PROMPT = "You are the Acme assistant.";
/** A run scenario without the live version states (they follow the files, the rest is frozen). */
const snapshot = ({ promptState, judgePromptState, ...frozen }: any) => frozen;
let t: TestApp;

/** Boots the app with the given scenarios saved through the API and the stub gateway answering with defaults. */
async function boot(scenarios: ReturnType<typeof scenario>[], config?: TestAppOptions["config"], gatewayTuning?: TestAppOptions["gatewayTuning"], wrapStore?: TestAppOptions["wrapStore"]) {
  t = await startTestApp({ prompts: { "assistant.md": PROMPT }, config, gatewayTuning, wrapStore });
  for (const s of scenarios) assert.equal((await t.api("POST", "/api/scenarios", s)).status, 201);
  t.gateway.fallback("test-model", { content: "Happy to help.", model: "test-model-2026-01", cost: 0.01 });
  t.gateway.fallback("judge-model", { content: judgeJson(), cost: 0.002 });
}
const startRun = (body: Record<string, unknown> = {}) =>
  t.api("POST", "/api/runs", { label: "candidate", model: "test-model", params: {}, samplesPerScenario: 1, ...body });

afterEach(async () => {
  await t?.close();
});

describe("creating a run: snapshots and recorded configuration", () => {
  it("snapshots scenarios and prompt text with content hashes, and later file edits do not change them", async () => {
    await boot([scenario("a"), scenario("b")]);
    const created = await startRun({ params: { max_tokens: 50, reasoning_effort: "low" } });
    assert.equal(created.status, 201);
    const before = await t.waitForRun(created.body.id);

    await t.writePrompt("assistant.md", "A completely different prompt.");
    await t.api("PUT", "/api/scenarios/a", scenario("a", "support", { title: "Renamed" }));
    const after = (await t.api("GET", `/api/runs/${created.body.id}`)).body;

    assert.deepEqual(after.scenarios.map(snapshot), before.scenarios.map(snapshot));
    const a = after.scenarios.find((s: any) => s.scenarioId === "a");
    assert.equal(a.systemPrompt, PROMPT);
    assert.equal(a.scenario.title, "Scenario a");
    assert.match(a.scenarioHash, /^[0-9a-f]{64}$/);
    assert.match(a.promptHash, /^[0-9a-f]{64}$/);
    assert.equal(a.judgeSystemPrompt, PROMPT);
    const b = after.scenarios.find((s: any) => s.scenarioId === "b");
    assert.notEqual(a.scenarioHash, b.scenarioHash);
    assert.equal(a.promptHash, b.promptHash);
    assert.equal(after.prompt, null);

    // A new run sees the edited files, with a different hash for the edited scenario.
    const second = await t.waitForRun((await startRun()).body.id);
    const a2 = second.scenarios.find((s: any) => s.scenarioId === "a");
    assert.equal(a2.systemPrompt, "A completely different prompt.");
    assert.equal(a2.scenario.title, "Renamed");
    assert.notEqual(a2.scenarioHash, a.scenarioHash);
    assert.notEqual(a2.promptHash, a.promptHash);
  });

  it("gives a scenario the same hash whatever the order of its rubric", async () => {
    await boot([scenario("a")]);
    const first = await t.waitForRun((await startRun()).body.id);
    const reversed = scenario("a").rubric.slice().reverse();
    assert.equal((await t.api("PUT", "/api/scenarios/a", scenario("a", "support", { rubric: reversed }))).status, 200);
    const second = await t.waitForRun((await startRun()).body.id);
    assert.deepEqual(second.scenarios[0].scenario.rubric.map((c: any) => c.id), ["accurate", "polite"]);
    assert.equal(second.scenarios[0].scenarioHash, first.scenarios[0].scenarioHash);
  });

  it("plays the snapshot, not the current files, for conversations that run after an edit", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.fallback("test-model", { content: "ok", delayMs: 80 });
    const id = (await startRun({ samplesPerScenario: 2 })).body.id;
    await t.writePrompt("assistant.md", "Edited while running.");
    await t.waitForRun(id);
    for (const r of t.gateway.requestsFor("test-model")) assert.equal(r.messages[0]!.content, PROMPT);
  });

  it("records run settings: label, model params as-is, samples, baseline, simulator and judge models and params", async () => {
    await boot([scenario("a")], {
      simulator: { model: "sim-model", params: { temperature: 0.1 } },
      judge: { model: "judge-model", params: { temperature: 0, reasoning_effort: "low" } },
    });
    const base = await startRun({ label: "baseline" });
    await t.waitForRun(base.body.id);
    const id = (await startRun({ label: "My run", params: { max_tokens: 321, custom: { x: 1 } }, samplesPerScenario: 3, baselineRunId: base.body.id })).body.id;
    const run = await t.waitForRun(id);
    assert.equal(run.label, "My run");
    assert.equal(run.model, "test-model");
    assert.deepEqual(run.modelParams, { max_tokens: 321, custom: { x: 1 } });
    assert.equal(run.samplesPerScenario, 3);
    assert.equal(run.baselineRunId, base.body.id);
    assert.deepEqual(run.simulator, { model: "sim-model", params: { temperature: 0.1 } });
    assert.deepEqual(run.judge, { model: "judge-model", params: { temperature: 0, reasoning_effort: "low" } });
    const sent = t.gateway.requestsFor("test-model").at(-1)!.body;
    assert.equal(sent.max_tokens, 321);
    assert.deepEqual(sent.custom, { x: 1 });
    assert.equal(sent.temperature, undefined);
  });

  it("selects all scenarios or one category, and creates one conversation per scenario and sample", async () => {
    await boot([scenario("a", "support"), scenario("b", "support"), scenario("c", "sales")]);
    const all = await t.waitForRun((await startRun({ samplesPerScenario: 2 })).body.id);
    assert.equal(all.conversations.length, 6);
    assert.deepEqual(all.conversations.map((c: any) => [c.scenarioId, c.sampleIndex]), [["a", 0], ["a", 1], ["b", 0], ["b", 1], ["c", 0], ["c", 1]]);

    const sales = await t.waitForRun((await startRun({ category: "sales", samplesPerScenario: 3 })).body.id);
    assert.deepEqual(sales.scenarios.map((s: any) => s.scenarioId), ["c"]);
    assert.equal(sales.conversations.length, 3);
  });

  it("rejects invalid requests with field errors and creates nothing", async () => {
    await boot([scenario("a")]);
    const bad = await t.api("POST", "/api/runs", { model: "", params: [1], samplesPerScenario: 0, baselineRunId: "00000000000000000000000000", category: "nope" });
    assert.equal(bad.status, 422);
    assert.deepEqual(Object.keys(bad.body.errors).sort(), ["baselineRunId", "category", "model", "params", "samplesPerScenario"]);
    assert.deepEqual((await t.api("GET", "/api/runs")).body.runs, []);
    assert.equal(t.gateway.requests.length, 0);
  });

  it("asks for a judge model when none is chosen and JUDGE_MODEL is unset", async () => {
    await boot([scenario("a")], { judge: { model: undefined, params: {} } });
    const res = await startRun();
    assert.equal(res.status, 422);
    assert.deepEqual(Object.keys(res.body.errors), ["judgeModel"]);
    assert.equal(res.body.errors.judgeModel.code, "role_model_missing");
    assert.deepEqual(res.body.errors.judgeModel.params, { role: "judge", envVar: "JUDGE_MODEL" });
    assert.match(res.body.errors.judgeModel.message, /JUDGE_MODEL/);
  });

  it("names GATEWAY_BASE_URL when the gateway is not configured", async () => {
    await boot([scenario("a")], { gateway: {} });
    const res = await startRun();
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "config_error");
    assert.match(res.body.error.params.detail, /GATEWAY_BASE_URL/);
  });

  it("uses the simulator and judge models chosen for the run instead of the defaults", async () => {
    await boot([scenario("a", "support", { user: { persona: "A customer.", goal: "Get help.", opening: [], maxTurns: 1 } })]);
    t.gateway.fallback("other-sim", "Hi, I need help.");
    t.gateway.fallback("other-judge", judgeJson());
    const res = await startRun({ simulatorModel: "other-sim", judgeModel: "other-judge" });
    assert.equal(res.status, 201);
    const run = await t.waitForRun(res.body.id);
    assert.equal(run.simulator.model, "other-sim");
    assert.equal(run.judge.model, "other-judge");
    assert.equal(run.conversations[0].status, "done");
    assert.equal(t.gateway.requestsFor("sim-model").length + t.gateway.requestsFor("judge-model").length, 0);
    assert.equal(t.gateway.requestsFor("other-sim").length, 1);
    assert.equal(t.gateway.requestsFor("other-judge").length, 1);
  });
});

describe("conversations", () => {
  it("stores turns, reported model, usage, cost per role, latency, status and the judgements per criterion", async () => {
    await boot([scenario("a", "support", { user: { persona: "A customer.", goal: "Get help.", opening: ["Hi"], maxTurns: 2 } })]);
    t.gateway.script("test-model", [
      { content: "First answer.", model: "test-model-2026-01", cost: 0.01, usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }, delayMs: 30 },
      { content: "Second answer.", model: "test-model-2026-02", cost: 0.02, usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } },
    ]);
    t.gateway.script("sim-model", [{ content: "Tell me more.", cost: 0.001, usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }]);
    t.gateway.script("judge-model", [{ content: judgeJson("pass", "fail"), cost: 0.005, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }]);

    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(run.conversations.length, 1);
    const c = run.conversations[0];
    assert.equal(c.status, "done");
    assert.equal(c.error, null);
    assert.deepEqual(c.turns, [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "First answer." },
      { role: "user", content: "Tell me more." },
      { role: "assistant", content: "Second answer." },
    ]);
    assert.equal(c.reportedModel, "test-model-2026-02");
    assert.deepEqual(c.cost, { underTest: 0.03, simulator: 0.001, judge: 0.005 });
    assert.equal(c.usage.underTest.totalTokens, 80);
    assert.equal(c.usage.underTest.calls, 2);
    assert.equal(c.usage.simulator.totalTokens, 10);
    assert.equal(c.usage.judge.totalTokens, 120);
    assert.equal(typeof c.latencyMs, "number");
    assert.ok(c.latencyMs >= 30, `latency covers the model calls, got ${c.latencyMs}`);
    assert.deepEqual(c.judgements, [
      { criterionId: "polite", verdict: "pass", reason: "polite: pass", source: "judge", detail: null },
      { criterionId: "accurate", verdict: "fail", reason: "accurate: fail", source: "judge", detail: null },
    ]);
  });

  it("stores null cost when the gateway reports none", async () => {
    await boot([scenario("a")]);
    t.gateway.fallback("test-model", { content: "ok" });
    t.gateway.fallback("judge-model", { content: judgeJson() });
    const run = await t.waitForRun((await startRun()).body.id);
    assert.deepEqual(run.conversations[0].cost, { underTest: null, simulator: 0, judge: null });
    assert.ok(run.conversations[0].usage.underTest.totalTokens > 0);
  });

  it("marks a conversation errored with the gateway error and still completes the run", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.script("test-model", [{ status: 400 }]);
    const run = await t.waitForRun((await startRun({ samplesPerScenario: 3 })).body.id);
    assert.equal(run.status, "done");
    const [first, ...rest] = run.conversations;
    assert.equal(first.status, "errored");
    assert.match(first.error, /400/);
    assert.deepEqual(first.judgements, []);
    assert.deepEqual(rest.map((c: any) => c.status), ["done", "done"]);
    assert.deepEqual(run.progress, { runId: run.id, status: "done", total: 3, pending: 0, running: 0, done: 2, errored: 1 });
  });

  it("marks a conversation errored when the judge is invalid twice, keeping usage already spent", async () => {
    await boot([scenario("a")]);
    t.gateway.script("judge-model", [{ content: "garbage", cost: 0.001 }, { content: "more garbage", cost: 0.001 }]);
    const run = await t.waitForRun((await startRun()).body.id);
    const c = run.conversations[0];
    assert.equal(run.status, "done");
    assert.equal(c.status, "errored");
    assert.match(c.error, /judge returned invalid output twice/);
    assert.equal(c.usage.judge.calls, 2);
    assert.equal(c.cost.judge, 0.002);
    assert.equal(t.gateway.requestsFor("judge-model").length, 2);
  });

  it("completes a run in which every conversation errors", async () => {
    await boot([scenario("a"), scenario("b")]);
    t.gateway.fallback("test-model", { status: 503 });
    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(run.status, "done");
    assert.deepEqual(run.conversations.map((c: any) => c.status), ["errored", "errored"]);
  });
});

describe("concurrency", () => {
  it("never has more gateway calls in flight than the configured limit", async () => {
    await boot(["a", "b", "c"].map((id) => scenario(id)), { concurrency: 2 });
    t.gateway.fallback("test-model", { content: "ok", delayMs: 60 });
    t.gateway.fallback("judge-model", { content: judgeJson(), delayMs: 20 });
    const run = await t.waitForRun((await startRun({ samplesPerScenario: 3 })).body.id);
    assert.equal(run.conversations.filter((c: any) => c.status === "done").length, 9);
    assert.equal(t.gateway.maxInFlight, 2, "limit is reached but not exceeded");
  });

  it("applies the limit across simultaneous runs", async () => {
    await boot([scenario("a")], { concurrency: 3 });
    t.gateway.fallback("test-model", { content: "ok", delayMs: 40 });
    const ids = [(await startRun({ samplesPerScenario: 4 })).body.id, (await startRun({ samplesPerScenario: 4 })).body.id];
    await Promise.all(ids.map((id) => t.waitForRun(id)));
    assert.equal(t.gateway.maxInFlight, 3);
  });

  it("runs one conversation at a time with a limit of 1", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.fallback("test-model", { content: "ok", delayMs: 30 });
    await t.waitForRun((await startRun({ samplesPerScenario: 3 })).body.id);
    assert.equal(t.gateway.maxInFlight, 1);
  });
});

describe("run progress", () => {
  it("is read by polling GET /api/runs/:id; there is no event stream", async () => {
    await boot([scenario("a")]);
    const id = (await startRun()).body.id;
    assert.equal((await t.api("GET", `/api/runs/${id}/events`)).status, 404);
    assert.equal((await t.api("GET", "/api/runs/42/events")).status, 404);
    assert.equal((await t.api("GET", "/api/runs/42")).status, 404);
    assert.equal((await t.waitForRun(id)).progress.done, 1);
  });
});

describe("listing runs", () => {
  it("lists runs newest first with status and counts, and exposes them across a restart", async () => {
    await boot([scenario("a")]);
    const first = (await startRun({ label: "first" })).body.id;
    await t.waitForRun(first);
    const second = (await startRun({ label: "second", samplesPerScenario: 2 })).body.id;
    await t.waitForRun(second);

    const list = (await t.api("GET", "/api/runs")).body.runs;
    assert.deepEqual(list.map((r: any) => r.label), ["second", "first"]);
    assert.equal(list[0].status, "done");
    assert.equal(list[0].model, "test-model");
    assert.equal(list[0].progress.total, 2);
    assert.equal(list[0].progress.done, 2);
    assert.ok(!("conversations" in list[0]));

    t = await t.restart();
    const again = (await t.api("GET", "/api/runs")).body.runs;
    assert.deepEqual(again.map((r: any) => r.id), [second, first]);
    assert.equal((await t.api("GET", `/api/runs/${first}`)).body.conversations[0].judgements.length, 2);
  });
});

const startOne = (over: Record<string, unknown> = {}) => startRun({ samplesPerScenario: 1, ...over });

describe("gateway retries", () => {
  it("retries transient errors (5xx and 429) and then succeeds", async () => {
    await boot([scenario("a")]);
    t.gateway.script("test-model", [{ status: 503 }, { status: 429, headers: { "retry-after": "0" } }, { content: "finally", cost: 0.01 }]);
    const run = await t.waitForRun((await startOne()).body.id);
    assert.equal(run.conversations[0].status, "done");
    assert.equal(run.conversations[0].error, null);
    assert.equal(t.gateway.requestsFor("test-model").length, 3);
    assert.equal(run.conversations[0].usage.underTest.calls, 1);
  });

  it("honours Retry-After on 429, capped at the maximum delay", async () => {
    await boot([scenario("a")]);
    t.gateway.script("test-model", [{ status: 429, headers: { "retry-after": "3600" } }, { content: "ok" }]);
    const started = Date.now();
    const run = await t.waitForRun((await startOne()).body.id);
    const elapsed = Date.now() - started;
    assert.equal(run.conversations[0].status, "done");
    assert.ok(elapsed >= 45 && elapsed < 2000, `waited ${elapsed} ms (cap is 50 ms in tests)`);
  });

  it("does not retry other 4xx errors", async () => {
    await boot([scenario("a")]);
    t.gateway.fallback("test-model", { status: 400 });
    const run = await t.waitForRun((await startOne()).body.id);
    assert.equal(run.conversations[0].status, "errored");
    assert.match(run.conversations[0].error, /400/);
    assert.doesNotMatch(run.conversations[0].error, /attempts/);
    assert.equal(t.gateway.requestsFor("test-model").length, 1);
  });

  it("does not retry a malformed 2xx body", async () => {
    await boot([scenario("a")]);
    t.gateway.fallback("test-model", { rawBody: "<html>not json</html>" });
    const run = await t.waitForRun((await startOne()).body.id);
    assert.equal(run.conversations[0].status, "errored");
    assert.equal(t.gateway.requestsFor("test-model").length, 1);
  });

  it("marks the conversation errored after 3 failed attempts, with the attempt count and last error", async () => {
    await boot([scenario("a")]);
    t.gateway.script("test-model", [{ status: 502 }, { status: 503 }, { status: 504 }, { content: "never reached" }]);
    const run = await t.waitForRun((await startOne()).body.id);
    const c = run.conversations[0];
    assert.equal(c.status, "errored");
    assert.match(c.error, /504/);
    assert.match(c.error, /gave up after 3 attempts/);
    assert.equal(t.gateway.requestsFor("test-model").length, 3);
    assert.deepEqual(c.judgements, []);
  });

  it("retries a timed-out request", async () => {
    await boot([scenario("a")], undefined, { timeoutMs: 100 });
    t.gateway.script("test-model", [{ content: "too slow", delayMs: 400 }, { content: "in time" }]);
    const run = await t.waitForRun((await startOne()).body.id);
    assert.equal(run.conversations[0].status, "done");
    assert.equal(run.conversations[0].turns[1].content, "in time");
    assert.equal(t.gateway.requestsFor("test-model").length, 2);
  });

  it("reports a persistent timeout as errored with the attempt count", async () => {
    await boot([scenario("a")], undefined, { timeoutMs: 50 });
    t.gateway.fallback("test-model", { content: "slow", delayMs: 200 });
    const run = await t.waitForRun((await startOne()).body.id);
    assert.match(run.conversations[0].error, /timed out/);
    assert.match(run.conversations[0].error, /3 attempts/);
  });

  it("retries judge-call transient errors too, but a malformed judge answer is re-asked, not retried", async () => {
    await boot([scenario("a")]);
    t.gateway.script("judge-model", [{ status: 500 }, { content: "garbage" }, { content: judgeJson() }]);
    const run = await t.waitForRun((await startOne()).body.id);
    assert.equal(run.conversations[0].status, "done");
    assert.equal(t.gateway.requestsFor("judge-model").length, 3);
  });
});

describe("Retry failed", () => {
  it("replays only the errored conversations, clears their old state and finishes the run", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.script("test-model", [{ content: "first ok" }, { status: 400 }, { content: "third ok" }]);
    const id = (await startRun({ samplesPerScenario: 3 })).body.id;
    const before = await t.waitForRun(id);
    assert.deepEqual(before.conversations.map((c: any) => c.status), ["done", "errored", "done"]);
    const requestsBefore = t.gateway.requests.length;
    const doneBefore = JSON.stringify([before.conversations[0], before.conversations[2]]);

    t.gateway.script("test-model", [{ content: "recovered", cost: 0.5 }]);
    const retry = await t.api("POST", `/api/runs/${id}/retry-failed`);
    assert.equal(retry.status, 202);
    assert.equal(retry.body.retried, 1);
    const after = await t.waitForRun(id);

    assert.deepEqual(after.conversations.map((c: any) => c.status), ["done", "done", "done"]);
    assert.equal(after.conversations[1].error, null);
    assert.equal(after.conversations[1].turns[1].content, "recovered");
    assert.equal(after.conversations[1].judgements.length, 2);
    assert.equal(after.conversations[1].usage.underTest.calls, 1);
    assert.equal(JSON.stringify([after.conversations[0], after.conversations[2]]), doneBefore);
    assert.deepEqual(after.progress, { runId: id, status: "done", total: 3, pending: 0, running: 0, done: 3, errored: 0 });
    // Only the errored conversation played again (maxTurns 1: one under-test call per conversation).
    assert.equal(t.gateway.requestsFor("test-model").length, 3 + 1);
    assert.ok(t.gateway.requests.length > requestsBefore);
  });

  it("is refused with 409 while the run is still running, and for unknown runs and runs with nothing errored", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.script("test-model", [{ status: 400 }, { content: "slow", delayMs: 300 }]);
    const id = (await startRun({ samplesPerScenario: 2 })).body.id;
    for (let i = 0; i < 100; i++) {
      const p = (await t.api("GET", `/api/runs/${id}`)).body.progress;
      if (p.errored === 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const refused = await t.api("POST", `/api/runs/${id}/retry-failed`);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "run_running");
    assert.ok(refused.body.message);
    await t.waitForRun(id);
    assert.equal(t.gateway.requestsFor("test-model").length, 2);

    const unknown = await t.api("POST", "/api/runs/00000000000000000000000000/retry-failed");
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body.error, { code: "not_found", params: { what: "run" } });
    t.gateway.fallback("test-model", "ok");
    const clean = (await startRun()).body.id;
    await t.waitForRun(clean);
    const nothing = await t.api("POST", `/api/runs/${clean}/retry-failed`);
    assert.equal(nothing.status, 409);
    assert.equal(nothing.body.error.code, "run_has_no_failures");
  });

  it("can be repeated: still-failing conversations stay errored and can be retried again", async () => {
    await boot([scenario("a")]);
    t.gateway.fallback("test-model", { status: 400 });
    const id = (await startRun()).body.id;
    await t.waitForRun(id);
    assert.equal((await t.api("POST", `/api/runs/${id}/retry-failed`)).status, 202);
    assert.equal((await t.waitForRun(id)).conversations[0].status, "errored");
    t.gateway.fallback("test-model", "now fine");
    assert.equal((await t.api("POST", `/api/runs/${id}/retry-failed`)).status, 202);
    assert.equal((await t.waitForRun(id)).conversations[0].status, "done");
  });
});

describe("resume after restart", () => {
  it("a new app on the same store plays only the conversations that have no file", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.fallback("test-model", { content: "slow", delayMs: 150 });
    const id = (await startRun({ samplesPerScenario: 3 })).body.id;
    for (let i = 0; i < 300 && (await t.api("GET", `/api/runs/${id}`)).body.progress.done === 0; i++) await new Promise((r) => setTimeout(r, 10));
    t = await t.restart(); // one conversation has its file; the one in flight is not stored on shutdown and the rest are lost with the queue
    const before = t.gateway.requestsFor("test-model").length;
    const run = await t.waitForRun(id);
    assert.deepEqual(run.conversations.map((c: any) => c.status), ["done", "done", "done"]);
    assert.equal(t.gateway.requestsFor("test-model").length - before, 2, "only the two missing conversations were played");
  });

  it("leaves finished conversations and runs untouched", async () => {
    await boot([scenario("a")]);
    const id = (await startRun()).body.id;
    const before = await t.waitForRun(id);
    t = await t.restart();
    assert.deepEqual((await t.api("GET", `/api/runs/${id}`)).body, before);
  });
});

describe("cancel", () => {
  it("starts no new conversations, keeps what finished, shows cancelled, and is not resumed after a restart", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.fallback("test-model", { content: "slow", delayMs: 100 });
    const id = (await startRun({ samplesPerScenario: 4 })).body.id;
    for (let i = 0; i < 100 && t.gateway.requestsFor("test-model").length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    const res = await t.api("POST", `/api/runs/${id}/cancel`);
    assert.equal(res.status, 200);
    assert.equal((await t.api("POST", `/api/runs/${id}/cancel`)).status, 200, "cancelling twice is fine");
    await new Promise((r) => setTimeout(r, 400));
    const run = (await t.api("GET", `/api/runs/${id}`)).body;
    assert.equal(run.status, "cancelled");
    assert.equal(run.progress.status, "cancelled");
    assert.equal(run.progress.done, 1, "the conversation in flight finished and was stored");
    assert.equal(t.gateway.requestsFor("test-model").length, 1);
    assert.equal((await t.api("GET", "/api/runs")).body.runs[0].status, "cancelled");
    assert.equal((await t.api("POST", `/api/runs/${id}/retry-failed`)).body.error.code, "run_cancelled");

    t = await t.restart();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.gateway.requestsFor("test-model").length, 1, "a cancelled run is not resumed");
    assert.equal((await t.api("GET", `/api/runs/${id}`)).body.status, "cancelled");
  });

  it("refuses a finished run and an unknown run", async () => {
    await boot([scenario("a")]);
    const id = (await startRun()).body.id;
    await t.waitForRun(id);
    const done = await t.api("POST", `/api/runs/${id}/cancel`);
    assert.equal(done.status, 409);
    assert.equal(done.body.error.code, "run_not_running");
    assert.equal((await t.api("POST", "/api/runs/00000000000000000000000000/cancel")).status, 404);
  });
});

describe("Retry failed state lives in the store", () => {
  it("a restart mid-retry resumes the retrying conversations", async () => {
    await boot([scenario("a")], { concurrency: 1 });
    t.gateway.fallback("test-model", { status: 400 });
    const id = (await startRun()).body.id;
    await t.waitForRun(id);
    t.gateway.fallback("test-model", { content: "recovered", delayMs: 100 });
    assert.equal((await t.api("POST", `/api/runs/${id}/retry-failed`)).status, 202);
    // Another instance (or request) sees the run as running while the retry is pending.
    assert.equal((await t.api("GET", `/api/runs/${id}`)).body.status, "running");
    t = await t.restart();
    const run = await t.waitForRun(id);
    assert.equal(run.conversations[0].status, "done");
  });
});

describe("prompt-version runs", () => {
  const SHORT_VERSION = "You are the terse Acme assistant.";
  const OTHER = "You are the sales assistant.";
  const bootVersions = async (wrapStore?: TestAppOptions["wrapStore"]) => {
    await boot([scenario("a"), scenario("b", "sales")], undefined, undefined, wrapStore);
    await t.writePrompt("assistant/short.md", SHORT_VERSION);
    await t.writePrompt("other.md", OTHER);
    await t.writePrompt("other/draft.md", "Draft sales prompt.");
    assert.equal((await t.api("POST", "/api/scenarios", scenario("c", "support", { systemPrompt: "other" }))).status, 201);
  };
  const versionRun = (over: Record<string, unknown> = {}) => startRun({ prompt: { family: "assistant", version: "short" }, ...over });

  it("plays only the family's scenarios; the model gets the tested version and the judge the current one", async () => {
    await bootVersions();
    const created = await versionRun();
    assert.equal(created.status, 201);
    const run = await t.waitForRun(created.body.id);
    assert.deepEqual(run.prompt, { family: "assistant", version: "short" });
    assert.deepEqual(run.scenarios.map((s: any) => s.scenarioId), ["a", "b"]);
    assert.deepEqual(run.conversations.map((c: any) => c.scenarioId), ["a", "b"]);
    const listed = (await t.api("GET", "/api/runs")).body.runs[0];
    assert.deepEqual(listed.prompt, { family: "assistant", version: "short" });

    const played = t.gateway.requestsFor("test-model");
    assert.equal(played.length, 2);
    for (const r of played) assert.equal(r.messages[0]!.content, SHORT_VERSION);
    const judged = t.gateway.requestsFor("judge-model");
    assert.equal(judged.length, 2);
    for (const r of judged) {
      assert.ok(r.messages[1]!.content.includes(`## Assistant system prompt\n${PROMPT}\n`));
      assert.ok(!r.messages[1]!.content.includes(SHORT_VERSION));
    }
  });

  it("snapshots both prompts and hashes the tested version's text; a plain run gives both roles the same prompt", async () => {
    await bootVersions();
    const v = await t.waitForRun((await versionRun()).body.id);
    const p = await t.waitForRun((await startRun()).body.id);
    const va = v.scenarios.find((s: any) => s.scenarioId === "a");
    const pa = p.scenarios.find((s: any) => s.scenarioId === "a");
    assert.equal(va.systemPrompt, SHORT_VERSION);
    assert.equal(va.judgeSystemPrompt, PROMPT);
    assert.equal(pa.systemPrompt, PROMPT);
    assert.equal(pa.judgeSystemPrompt, PROMPT);
    assert.equal(va.scenarioHash, pa.scenarioHash);
    assert.notEqual(va.promptHash, pa.promptHash);
  });

  it("narrows by category after selecting the family's scenarios", async () => {
    await bootVersions();
    const run = await t.waitForRun((await versionRun({ category: "sales" })).body.id);
    assert.deepEqual(run.scenarios.map((s: any) => s.scenarioId), ["b"]);
  });

  it("rejects an unknown version, the current version, an unknown family and an empty selection", async () => {
    await bootVersions();
    const err = async (prompt: unknown, extra: Record<string, unknown> = {}) => {
      const res = await startRun({ prompt, ...extra });
      assert.equal(res.status, 422);
      return res.body.errors;
    };
    const code = async (prompt: unknown, extra: Record<string, unknown> = {}) => {
      const e = (await err(prompt, extra)).prompt;
      assert.ok(e.message);
      return [e.code, e.params];
    };
    assert.deepEqual(await code({ family: "assistant", version: "nope" }), ["unknown_version", { version: "nope", family: "assistant" }]);
    assert.deepEqual(await code({ family: "assistant", version: "v1" }), ["current_version", { version: "v1" }]);
    assert.deepEqual(await code({ family: "gone", version: "short" }), ["unknown_prompt_family", { family: "gone" }]);
    // The pre-versions { original, variant } shape is gone.
    assert.deepEqual(await code({ original: "assistant", variant: "short" }), ["required", undefined]);
    assert.deepEqual(await code({ family: "assistant", version: "" }), ["required", undefined]);
    // "other" exists but no scenario of category "sales" uses it.
    assert.deepEqual(await code({ family: "other", version: "draft" }, { category: "sales" }), ["no_scenarios", { family: "other", category: "sales" }]);
    assert.deepEqual((await t.api("GET", "/api/runs")).body.runs, []);
    assert.equal(t.gateway.requests.length, 0);
  });

  it("Retry failed replays with the run's snapshots, ignoring later file edits", async () => {
    await bootVersions();
    t.gateway.script("test-model", [{ status: 400 }]);
    const id = (await versionRun({ category: "support" })).body.id;
    const before = await t.waitForRun(id);
    assert.equal(before.conversations[0].status, "errored");
    await t.writePrompt("assistant/short.md", "Edited short version.");
    await t.writePrompt("assistant.md", "Edited current version.");
    t.gateway.reset();
    t.gateway.fallback("test-model", { content: "ok" });
    t.gateway.fallback("judge-model", { content: judgeJson() });
    assert.equal((await t.api("POST", `/api/runs/${id}/retry-failed`)).status, 202);
    const after = await t.waitForRun(id);
    assert.equal(after.conversations[0].status, "done");
    assert.equal(t.gateway.requestsFor("test-model")[0]!.messages[0]!.content, SHORT_VERSION);
    assert.ok(t.gateway.requestsFor("judge-model")[0]!.messages[1]!.content.includes(`## Assistant system prompt\n${PROMPT}\n`));
    assert.deepEqual(after.scenarios.map(snapshot), before.scenarios.map(snapshot));
  });

  describe("compareVersion", () => {
    const pair = (over: Record<string, unknown> = {}) => versionRun({ compareVersion: "v1", label: "pair", ...over });

    it("creates the comparison run first and the tested run linked to it; id is the tested run; both record family and version", async () => {
      await bootVersions();
      const res = await pair({ category: "support", samplesPerScenario: 2, params: { max_tokens: 7 } });
      assert.equal(res.status, 201);
      const { id, baselineId } = res.body;
      assert.ok(baselineId < id);
      const base = await t.waitForRun(baselineId);
      const cand = await t.waitForRun(id);
      assert.equal(base.label, "pair");
      assert.equal(cand.label, "pair");
      assert.deepEqual(base.prompt, { family: "assistant", version: "v1" });
      assert.equal(base.baselineRunId, null);
      assert.deepEqual(cand.prompt, { family: "assistant", version: "short" });
      assert.equal(cand.baselineRunId, baselineId);
      for (const k of ["model", "modelParams", "samplesPerScenario", "simulator", "judge"]) assert.deepEqual(base[k], cand[k]);
      // identical scenario selection: only the family's scenarios, after the category filter ("c" uses "other")
      const ids = (r: any) => r.scenarios.map((s: any) => s.scenarioId);
      assert.deepEqual(ids(base), ["a"]);
      assert.deepEqual(ids(cand), ["a"]);
      assert.equal(base.conversations.length, 2);
      assert.equal(cand.conversations.length, 2);
      assert.equal(base.scenarios[0].systemPrompt, PROMPT);
      assert.equal(cand.scenarios[0].systemPrompt, SHORT_VERSION);
      assert.deepEqual([base.scenarios[0].promptVersion, cand.scenarios[0].promptVersion], ["v1", "short"]);
      assert.equal((await t.api("GET", "/api/runs")).body.runs.length, 2);
    });

    it("excludes scenarios of other families from both runs even without a category", async () => {
      await bootVersions();
      const { id, baselineId } = (await pair()).body;
      assert.deepEqual((await t.waitForRun(baselineId)).scenarios.map((s: any) => s.scenarioId), ["a", "b"]);
      assert.deepEqual((await t.waitForRun(id)).scenarios.map((s: any) => s.scenarioId), ["a", "b"]);
    });

    it("draft vs draft: each player gets its own version, both judges get the current version", async () => {
      await bootVersions();
      await t.writePrompt("assistant/other-draft.md", "You are the chatty assistant.");
      const res = await pair({ category: "support", compareVersion: "other-draft" });
      assert.equal(res.status, 201);
      const base = await t.waitForRun(res.body.baselineId);
      const cand = await t.waitForRun(res.body.id);
      assert.equal(base.label, "pair");
      assert.deepEqual(base.prompt, { family: "assistant", version: "other-draft" });
      assert.equal(cand.baselineRunId, base.id);
      assert.equal(base.scenarios[0].systemPrompt, "You are the chatty assistant.");
      assert.equal(base.scenarios[0].judgeSystemPrompt, PROMPT);
      assert.equal(cand.scenarios[0].systemPrompt, SHORT_VERSION);
      assert.equal(cand.scenarios[0].judgeSystemPrompt, PROMPT);
      const played = t.gateway.requestsFor("test-model").map((r) => r.messages[0]!.content).sort();
      assert.deepEqual(played, ["You are the chatty assistant.", SHORT_VERSION].sort());
      const judged = t.gateway.requestsFor("judge-model");
      assert.equal(judged.length, 2);
      for (const r of judged) {
        assert.ok(r.messages[1]!.content.includes(`## Assistant system prompt\n${PROMPT}\n`));
        assert.ok(!r.messages[1]!.content.includes(SHORT_VERSION));
        assert.ok(!r.messages[1]!.content.includes("chatty"));
      }
    });

    it("Retry failed on a pair's runs replays each run's own snapshot", async () => {
      await bootVersions();
      await t.writePrompt("assistant/other-draft.md", "You are the chatty assistant.");
      t.gateway.script("test-model", [{ status: 400 }, { status: 400 }]);
      const { id, baselineId } = (await pair({ category: "support", compareVersion: "other-draft" })).body;
      await t.waitForRun(id);
      await t.waitForRun(baselineId);
      await t.writePrompt("assistant/short.md", "Edited.");
      await t.writePrompt("assistant/other-draft.md", "Edited too.");
      t.gateway.reset();
      t.gateway.fallback("test-model", { content: "ok" });
      t.gateway.fallback("judge-model", { content: judgeJson() });
      for (const rid of [baselineId, id]) assert.equal((await t.api("POST", `/api/runs/${rid}/retry-failed`)).status, 202);
      await t.waitForRun(id);
      await t.waitForRun(baselineId);
      const played = t.gateway.requestsFor("test-model").map((r) => r.messages[0]!.content).sort();
      assert.deepEqual(played, ["You are the chatty assistant.", SHORT_VERSION].sort());
    });

    it("is atomic: if the tested run cannot be written, the comparison run is not left behind and nothing is queued", async () => {
      // The store refuses to write a run.json that links a baseline: the tested run, written second.
      const failTested = (inner: BlobStore): BlobStore =>
        Object.assign(Object.create(inner) as BlobStore, {
          putIfAbsent: (key: string, body: string) => {
            if (key.endsWith("/run.json") && /"baselineRunId": "/.test(body)) return Promise.reject(new Error("injected failure"));
            return inner.putIfAbsent(key, body);
          },
        });
      await bootVersions(failTested);
      const res = await pair();
      assert.equal(res.status, 500);
      assert.deepEqual((await t.api("GET", "/api/runs")).body.runs, []);
      assert.equal(t.gateway.requests.length, 0);
    });

    it("a plain run answers with baselineId null", async () => {
      await bootVersions();
      assert.equal((await startRun()).body.baselineId, null);
    });

    it("rejects each invalid combination with a field-level error, creating nothing", async () => {
      await bootVersions();
      const first = (await startRun()).body.id;
      await t.waitForRun(first);
      const requestsBefore = t.gateway.requests.length;
      const errs = async (over: Record<string, unknown>, base: () => Promise<any> = () => pair(over)) => {
        const res = await base();
        assert.equal(res.status, 422);
        return res.body.errors;
      };
      const codeOf = (e: any) => (assert.ok(e.message), e.code);
      assert.equal(codeOf((await errs({}, () => startRun({ compareVersion: "v1" }))).compareVersion), "compare_version_without_prompt");
      assert.equal(codeOf((await errs({ baselineRunId: first })).compareVersion), "compare_version_with_baseline");
      assert.equal(codeOf((await errs({ compareVersion: "short" })).compareVersion), "compare_version_same");
      const nope = (await errs({ compareVersion: "nope" })).compareVersion;
      assert.deepEqual([nope.code, nope.params], ["unknown_version", { version: "nope", family: "assistant" }]);
      assert.equal(codeOf((await errs({ compareVersion: "" })).compareVersion), "required");
      assert.equal(codeOf((await errs({ prompt: { family: "assistant", version: "nope" } })).prompt), "unknown_version");
      assert.equal(codeOf((await errs({ prompt: { family: "assistant", version: "v1" } })).prompt), "current_version");
      assert.equal(codeOf((await errs({ prompt: { family: "gone", version: "short" } })).prompt), "unknown_prompt_family");
      // no scenario of the family is left after the category filter
      assert.equal(codeOf((await errs({ prompt: { family: "other", version: "draft" }, compareVersion: "v1", category: "sales" })).prompt), "no_scenarios");
      assert.equal((await t.api("GET", "/api/runs")).body.runs.length, 1);
      assert.equal(t.gateway.requests.length, requestsBefore);
    });

    it("ignores the retired withBaseline field, giving a plain run", async () => {
      await bootVersions();
      const res = await versionRun({ withBaseline: true });
      assert.equal(res.status, 201);
      assert.equal(res.body.baselineId, null);
    });
  });
});

describe("prompt families: model runs", () => {
  const manifest = (current: string) => `title: Assistant\ncategory: support\ncurrent: ${current}\nversions:\n  - id: v1\n  - id: v2\n`;

  it("plays each scenario's family current version; the player and the judge get its text, and the run scenarios record family and version", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("other.md", "You are the sales assistant.");
    assert.equal((await t.api("POST", "/api/scenarios", scenario("b", "sales", { systemPrompt: "other" }))).status, 201);
    await t.writePrompt("assistant/v2.md", "You are the NEW assistant.");
    await t.writePrompt("assistant/prompt.yaml", manifest("v2"));
    const run = await t.waitForRun((await startRun()).body.id);

    assert.equal(run.prompt, null);
    const byId = Object.fromEntries(run.scenarios.map((s: any) => [s.scenarioId, s]));
    assert.deepEqual([byId.a.promptFamily, byId.a.promptVersion], ["assistant", "v2"]);
    assert.deepEqual([byId.b.promptFamily, byId.b.promptVersion], ["other", "v1"]);
    assert.equal(byId.a.systemPrompt, "You are the NEW assistant.");
    assert.equal(byId.a.judgeSystemPrompt, "You are the NEW assistant.");
    const played = t.gateway.requestsFor("test-model").map((r) => r.messages[0]!.content).sort();
    assert.deepEqual(played, ["You are the NEW assistant.", "You are the sales assistant."]);
    const judged = t.gateway.requestsFor("judge-model").map((r) => r.messages[1]!.content);
    assert.equal(judged.filter((m) => m.includes("## Assistant system prompt\nYou are the NEW assistant.\n")).length, 1);
    assert.ok(judged.every((m) => !m.includes(PROMPT)));
  });

  it("a prompt-version run records the tested version per scenario while the judge gets the current one", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("assistant/short.md", "Be terse.");
    const run = await t.waitForRun((await startRun({ prompt: { family: "assistant", version: "short" } })).body.id);
    assert.deepEqual(run.prompt, { family: "assistant", version: "short" });
    assert.deepEqual([run.scenarios[0].promptFamily, run.scenarios[0].promptVersion], ["assistant", "short"]);
    assert.equal(run.scenarios[0].judgeSystemPrompt, PROMPT);
  });
});

describe("run display: family, version, judged against and edited state", () => {
  const manifest = (current: string, versions = ["v1", "short"]) => `title: Assistant\ncategory: support\ncurrent: ${current}\nversions:\n${versions.map((v) => `  - id: ${v}`).join("\n")}\n`;
  const at = (id: number) => t.api("GET", `/api/runs/${id}`).then((r) => r.body);
  const listed = async (id: number) => ((await t.api("GET", "/api/runs")).body.runs as any[]).find((r) => r.id === id);

  it("a model run has no prompt badge but lists the version each family played and what it was judged against", async () => {
    await boot([scenario("a")]);
    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(run.prompt, null);
    assert.equal(run.promptState, null);
    assert.deepEqual(run.promptsPlayed, [{ family: "assistant", version: "v1", state: "unchanged" }]);
    assert.deepEqual(run.judgedAgainst, [{ family: "assistant", version: "v1", state: "unchanged" }]);
    assert.equal((await listed(run.id)).promptState, null);
  });

  it("a prompt-version run exposes the tested version and the current version it was judged against", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("assistant/short.md", "Be terse.");
    const run = await t.waitForRun((await startRun({ prompt: { family: "assistant", version: "short" } })).body.id);
    assert.deepEqual(run.prompt, { family: "assistant", version: "short" });
    assert.equal(run.promptState, "unchanged");
    assert.equal((await listed(run.id)).promptState, "unchanged");
    assert.deepEqual(run.promptsPlayed, [{ family: "assistant", version: "short", state: "unchanged" }]);
    assert.deepEqual(run.judgedAgainst, [{ family: "assistant", version: "v1", state: "unchanged" }]);
    assert.equal(run.scenarios[0].judgePromptVersion, "v1");
  });

  it("a pair shows each run's own version, both judged against the same current version", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("assistant/short.md", "Be terse.");
    const res = await startRun({ prompt: { family: "assistant", version: "short" }, compareVersion: "v1" });
    const tested = await t.waitForRun(res.body.id);
    const compared = await t.waitForRun(res.body.baselineId);
    assert.deepEqual(tested.promptsPlayed, [{ family: "assistant", version: "short", state: "unchanged" }]);
    assert.deepEqual(compared.promptsPlayed, [{ family: "assistant", version: "v1", state: "unchanged" }]);
    assert.deepEqual(tested.judgedAgainst, compared.judgedAgainst);
  });

  it("adopting another version later does not change what a run was judged against", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("assistant/short.md", "Be terse.");
    const run = await t.waitForRun((await startRun()).body.id);
    await t.writePrompt("assistant/prompt.yaml", manifest("short"));
    const after = await at(run.id);
    assert.deepEqual(after.judgedAgainst, [{ family: "assistant", version: "v1", state: "unchanged" }]);
    assert.deepEqual(after.promptsPlayed, [{ family: "assistant", version: "v1", state: "unchanged" }]);
  });

  it("marks a version edited since the run when its file no longer matches the snapshot, in the list and the detail", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("assistant/short.md", "Be terse.");
    const run = await t.waitForRun((await startRun({ prompt: { family: "assistant", version: "short" } })).body.id);
    await t.writePrompt("assistant/short.md", "Be terse, but kind.");
    const after = await at(run.id);
    assert.equal(after.promptState, "edited");
    assert.equal(after.scenarios[0].promptState, "edited");
    assert.deepEqual(after.promptsPlayed, [{ family: "assistant", version: "short", state: "edited" }]);
    assert.deepEqual(after.judgedAgainst.map((j: any) => j.state), ["unchanged"]);
    assert.equal((await listed(run.id)).promptState, "edited");
    // Editing the judge's version marks that one.
    await t.writePrompt("assistant/v1.md", "You are the Acme assistant, edited.");
    assert.deepEqual((await at(run.id)).judgedAgainst, [{ family: "assistant", version: "v1", state: "edited" }]);
    // Putting the text back is not an edit.
    await t.writePrompt("assistant/short.md", "Be terse.");
    assert.equal((await at(run.id)).promptState, "unchanged");
  });

  it("marks a version whose file is gone as missing, and still shows the snapshot", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("assistant/short.md", "Be terse.");
    const run = await t.waitForRun((await startRun({ prompt: { family: "assistant", version: "short" } })).body.id);
    await rm(path.join(t.promptsDir, "assistant", "short.md"));
    await t.writePrompt("assistant/prompt.yaml", manifest("v1", ["v1"]));
    const after = await at(run.id);
    assert.equal(after.promptState, "missing");
    assert.equal((await listed(run.id)).promptState, "missing");
    assert.deepEqual(after.promptsPlayed, [{ family: "assistant", version: "short", state: "missing" }]);
    assert.equal(after.scenarios[0].systemPrompt, "Be terse.");
  });

  it("a whole family folder gone marks its versions missing", async () => {
    await boot([scenario("a")]);
    const run = await t.waitForRun((await startRun()).body.id);
    await rm(path.join(t.promptsDir, "assistant"), { recursive: true });
    const after = await at(run.id);
    assert.deepEqual(after.promptsPlayed, [{ family: "assistant", version: "v1", state: "missing" }]);
    assert.deepEqual(after.judgedAgainst, [{ family: "assistant", version: "v1", state: "missing" }]);
  });

  it("the scorecard sides carry the version state too", async () => {
    await boot([scenario("a")]);
    await t.writePrompt("assistant/short.md", "Be terse.");
    const res = await startRun({ prompt: { family: "assistant", version: "short" }, compareVersion: "v1" });
    await t.waitForRun(res.body.baselineId);
    await t.waitForRun(res.body.id);
    await t.writePrompt("assistant/short.md", "Changed.");
    const card = (await t.api("GET", `/api/scorecard?candidate=${res.body.id}`)).body;
    assert.equal(card.candidate.promptState, "edited");
    assert.equal(card.baseline.promptState, "unchanged");
    assert.deepEqual(card.candidate.prompt, { family: "assistant", version: "short" });
  });
});
