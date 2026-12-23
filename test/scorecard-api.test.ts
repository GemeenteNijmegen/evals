import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const scenario = (id: string, category = "support") => ({
  id,
  title: `Scenario ${id}`,
  category,
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello."], maxTurns: 1 },
  rubric: [
    { id: "polite", criterion: "The assistant is polite.", critical: false },
    { id: "accurate", criterion: "The assistant is accurate.", critical: true },
  ],
});
const judgeJson = (polite: string, accurate: string) =>
  JSON.stringify({ verdicts: [{ id: "polite", verdict: polite, reason: "r" }, { id: "accurate", verdict: accurate, reason: "r" }] });

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

async function boot() {
  t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." } });
  assert.equal((await t.api("POST", "/api/scenarios", scenario("a"))).status, 201);
  t.gateway.fallback("test-model", { content: "Hi.", cost: 0.01 });
}
async function run(judge: string, extra: Record<string, unknown> = {}) {
  t.gateway.script("judge-model", [{ content: judge, cost: 0.002 }]);
  const created = await t.api("POST", "/api/runs", { label: "r", model: "test-model", samplesPerScenario: 1, ...extra });
  assert.equal(created.status, 201);
  await t.waitForRun(created.body.id);
  return created.body.id as number;
}

describe("GET /api/scorecard", () => {
  it("compares two runs, with counts, regression, critical failure and cost", async () => {
    await boot();
    const base = await run(judgeJson("pass", "pass"));
    const cand = await run(judgeJson("fail", "fail"), { baselineRunId: base });
    const baseDetail = (await t.api("GET", `/api/runs/${base}`)).body;
    const candDetail = (await t.api("GET", `/api/runs/${cand}`)).body;

    const { status, body } = await t.api("GET", `/api/scorecard?candidate=${cand}&baseline=${base}`);
    assert.equal(status, 200);
    assert.deepEqual([body.overall.candidate.passes, body.overall.candidate.total], [0, 1]);
    assert.deepEqual([body.overall.baseline.passes, body.overall.baseline.total], [1, 1]);
    assert.equal(body.overall.regression, true);
    assert.deepEqual(body.overall.candidate.failIds, [candDetail.conversations[0].id]);
    assert.deepEqual(body.overall.baseline.passIds, [baseDetail.conversations[0].id]);
    assert.equal(body.criteria[0].regression, true);
    assert.deepEqual(body.criticalFailures.map((f: any) => [f.criterionId, f.conversationIds]), [["accurate", [candDetail.conversations[0].id]]]);
    assert.equal(body.candidate.cost.underTest.cost, 0.01);
    assert.equal(body.candidate.cost.underTest.perConversation.cost, 0.01);
    assert.equal(body.costChange.cost, 0);
    assert.deepEqual(body.scenarioVersions.differing, []);
  });

  it("defaults the baseline to the candidate's stored baseline run", async () => {
    await boot();
    const base = await run(judgeJson("pass", "pass"));
    const cand = await run(judgeJson("pass", "pass"), { baselineRunId: base });
    const { status, body } = await t.api("GET", `/api/scorecard?candidate=${cand}`);
    assert.equal(status, 200);
    assert.equal(body.baseline.runId, base);
  });

  it("gives a candidate-only scorecard when there is no baseline", async () => {
    await boot();
    const cand = await run(judgeJson("pass", "pass"));
    const { status, body } = await t.api("GET", `/api/scorecard?candidate=${cand}`);
    assert.equal(status, 200);
    assert.equal(body.baseline, null);
    assert.equal(body.overall.candidate.passes, 1);
  });

  it("refuses runs with different judge or simulator models with 409", async () => {
    await boot();
    const base = await run(judgeJson("pass", "pass"));
    t.config.judge = { model: "judge-model-2", params: {} };
    t.gateway.fallback("judge-model-2", { content: judgeJson("pass", "pass") });
    const otherJudge = (await t.api("POST", "/api/runs", { label: "r", model: "test-model", samplesPerScenario: 1 })).body.id;
    await t.waitForRun(otherJudge);
    let r = await t.api("GET", `/api/scorecard?candidate=${otherJudge}&baseline=${base}`);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "incomparable_runs");
    assert.deepEqual(Object.keys(r.body.error.params), ["judge"]);
    assert.match(r.body.error.params.judge, /judge-model-2 vs judge-model/);
    assert.match(r.body.message, /judge models differ/);
    assert.ok(r.body.message);

    t.config.judge = { model: "judge-model", params: {} };
    t.config.simulator = { model: "sim-model-2", params: {} };
    const otherSim = await run(judgeJson("pass", "pass"));
    r = await t.api("GET", `/api/scorecard?candidate=${otherSim}&baseline=${base}`);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "incomparable_runs");
    assert.deepEqual(Object.keys(r.body.error.params), ["simulator"]);
  });

  it("answers 400 for missing or malformed ids and 404 for unknown runs", async () => {
    await boot();
    const cand = await run(judgeJson("pass", "pass"));
    assert.equal((await t.api("GET", "/api/scorecard")).status, 400);
    assert.equal((await t.api("GET", "/api/scorecard?candidate=abc")).status, 400);
    assert.equal((await t.api("GET", `/api/scorecard?candidate=${cand}&baseline=x`)).status, 400);
    assert.equal((await t.api("GET", "/api/scorecard?candidate=00000000000000000000000000")).status, 404);
    assert.equal((await t.api("GET", `/api/scorecard?candidate=${cand}&baseline=00000000000000000000000000`)).status, 404);
  });
});
