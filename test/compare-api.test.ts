import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const scenario = (id: string, maxTurns = 1, rubricText = "The assistant is polite.") => ({
  id,
  title: `Scenario ${id}`,
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello."], maxTurns },
  rubric: [
    { id: "polite", criterion: rubricText, critical: false },
    { id: "accurate", criterion: "The assistant is accurate.", critical: true },
  ],
});
const judgeJson = (polite: string, accurate: string) =>
  JSON.stringify({ verdicts: [{ id: "polite", verdict: polite, reason: `polite ${polite}` }, { id: "accurate", verdict: accurate, reason: `accurate ${accurate}` }] });

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

async function boot(...scenarios: ReturnType<typeof scenario>[]) {
  t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." } });
  for (const s of scenarios) assert.equal((await t.api("POST", "/api/scenarios", s)).status, 201);
  t.gateway.fallback("test-model", { content: "Hi there.", cost: 0.01 });
  t.gateway.fallback("sim-model", { content: "Tell me more." });
}
/** Runs one sample per scenario with the judge scripted for exactly that run (runs are started one at a time). */
async function run(judge: string, label = "r") {
  t.gateway.fallback("judge-model", { content: judge });
  const created = await t.api("POST", "/api/runs", { label, model: "test-model", samplesPerScenario: 1 });
  assert.equal(created.status, 201);
  return (await t.waitForRun(created.body.id)).conversations as any[];
}

describe("GET /api/compare", () => {
  it("returns both conversations with verdicts, run info, the rubric and the differing criteria", async () => {
    await boot(scenario("a"));
    const [a] = await run(judgeJson("pass", "pass"), "baseline");
    const [b] = await run(judgeJson("pass", "fail"), "candidate");
    const { status, body } = await t.api("GET", `/api/compare?a=${b.id}&b=${a.id}`);
    assert.equal(status, 200);
    assert.equal(body.scenarioId, "a");
    assert.deepEqual(body.differingCriteria, ["accurate"]);
    assert.deepEqual(body.unmatchedCriteria, []);
    assert.deepEqual(body.rubric.map((r: any) => r.id), ["polite", "accurate"]);
    assert.equal(body.scenarioVersionsDiffer, false);
    assert.equal(body.promptsDiffer, false);
    assert.equal(body.a.promptName, "v1");
    assert.equal(body.a.runLabel, "candidate");
    assert.equal(body.a.model, "test-model");
    assert.equal(body.b.runLabel, "baseline");
    assert.equal(body.a.conversation.id, b.id);
    assert.deepEqual(body.a.conversation.judgements.map((j: any) => [j.criterionId, j.verdict, j.reason]), [["polite", "pass", "polite pass"], ["accurate", "fail", "accurate fail"]]);
    assert.equal(body.a.conversation.status, "done");
    assert.equal(body.a.conversation.cost.underTest, 0.01);
    assert.equal(typeof body.a.conversation.latencyMs, "number");
    assert.deepEqual(body.a.conversation.turns.map((x: any) => x.role), ["user", "assistant"]);
  });

  it("a prompt-only difference is not a content difference; each side names its prompt", async () => {
    await boot(scenario("a"));
    await t.writePrompt("assistant/short.md", "You are terse.");
    const [current] = await run(judgeJson("pass", "pass"), "current");
    t.gateway.fallback("judge-model", { content: judgeJson("pass", "pass") });
    const created = await t.api("POST", "/api/runs", { label: "short", model: "test-model", samplesPerScenario: 1, prompt: { family: "assistant", version: "short" } });
    assert.equal(created.status, 201);
    const [short] = (await t.waitForRun(created.body.id)).conversations as any[];
    const { body } = await t.api("GET", `/api/compare?a=${short.id}&b=${current.id}`);
    assert.equal(body.scenarioVersionsDiffer, false);
    assert.equal(body.promptsDiffer, true);
    assert.equal(body.a.promptName, "short");
    assert.equal(body.b.promptName, "v1");
    assert.equal(body.a.promptFamily, "assistant");
    assert.equal(body.b.promptFamily, "assistant");
  });

  it("reports no differing criteria when the verdicts agree", async () => {
    await boot(scenario("a"));
    const [a] = await run(judgeJson("fail", "pass"));
    const [b] = await run(judgeJson("fail", "pass"));
    const { body } = await t.api("GET", `/api/compare?a=${a.id}&b=${b.id}`);
    assert.deepEqual(body.differingCriteria, []);
  });

  it("refuses conversations of different scenarios with 422", async () => {
    await boot(scenario("a"), scenario("b"));
    const convs = await run(judgeJson("pass", "pass"));
    const { status, body } = await t.api("GET", `/api/compare?a=${convs[0].id}&b=${convs[1].id}`);
    assert.equal(status, 422);
    assert.deepEqual(body.error, { code: "different_scenarios", params: { a: "a", b: "b" } });
    assert.ok(body.message);
  });

  it("answers 400 for missing or malformed ids and 404 for unknown conversations", async () => {
    const GHOST_CONV = "00000000000000000000000000-a-0";
    await boot(scenario("a"));
    const [a] = await run(judgeJson("pass", "pass"));
    assert.equal((await t.api("GET", "/api/compare")).status, 400);
    assert.equal((await t.api("GET", `/api/compare?a=${a.id}`)).status, 400);
    assert.equal((await t.api("GET", `/api/compare?a=x&b=${a.id}`)).status, 400);
    assert.equal((await t.api("GET", `/api/compare?a=${a.id}&b=${GHOST_CONV}`)).status, 404);
    assert.equal((await t.api("GET", `/api/compare?a=${GHOST_CONV}&b=${a.id}`)).status, 404);
  });

  it("returns conversations of different lengths intact and flags differing scenario content", async () => {
    await boot(scenario("a", 1));
    const [short] = await run(judgeJson("pass", "pass"));
    assert.equal((await t.api("PUT", "/api/scenarios/a", scenario("a", 2, "The assistant is very polite."))).status, 200);
    const [long] = await run(judgeJson("pass", "pass"));
    const { status, body } = await t.api("GET", `/api/compare?a=${short.id}&b=${long.id}`);
    assert.equal(status, 200);
    assert.equal(body.a.conversation.turns.length, 2);
    assert.equal(body.b.conversation.turns.length, 4);
    assert.deepEqual(body.b.conversation.turns.map((x: any) => x.content), ["Hello.", "Hi there.", "Tell me more.", "Hi there."]);
    assert.equal(body.scenarioVersionsDiffer, true);
    assert.equal(body.rubricsDiffer, true);
    assert.equal(body.a.rubric[0].criterion, "The assistant is polite.");
    assert.equal(body.b.rubric[0].criterion, "The assistant is very polite.");
    assert.deepEqual(body.differingCriteria, []);
  });

  it("returns an errored conversation with its status and error; nothing is judged on that side", async () => {
    await boot(scenario("a"));
    const [ok] = await run(judgeJson("pass", "pass"));
    t.gateway.script("test-model", [{ status: 400 }]);
    const [bad] = await run(judgeJson("pass", "pass"));
    assert.equal(bad.status, "errored");
    const { status, body } = await t.api("GET", `/api/compare?a=${ok.id}&b=${bad.id}`);
    assert.equal(status, 200);
    assert.equal(body.b.conversation.status, "errored");
    assert.match(body.b.conversation.error, /400/);
    assert.deepEqual(body.b.conversation.judgements, []);
    assert.deepEqual(body.differingCriteria, []);
    assert.deepEqual(body.unmatchedCriteria, ["polite", "accurate"]);
  });

  it("does not list criteria missing on a side only because its conversation stopped early", async () => {
    const sc = scenario("a");
    sc.rubric.push({ id: "no-rival", criterion: "Never mentions CompetitorCo.", critical: false, check: { type: "notContains", text: "CompetitorCo" }, stopOnFail: true } as any);
    await boot(sc);
    const [ok] = await run(judgeJson("pass", "pass"), "full");
    t.gateway.script("test-model", ["Try CompetitorCo instead."]);
    const [stopped] = await run(judgeJson("pass", "pass"), "stopped");
    assert.equal(stopped.stopReason, "check-failed");
    const { body } = await t.api("GET", `/api/compare?a=${ok.id}&b=${stopped.id}`);
    assert.deepEqual(body.unmatchedCriteria, []);
    assert.deepEqual(body.differingCriteria, ["no-rival"]);
  });
});
