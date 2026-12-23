import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const mixed = () => ({
  id: "mixed",
  title: "Mixed",
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello, I need help."], maxTurns: 1 },
  rubric: [
    { id: "polite", criterion: "The assistant is polite." },
    { id: "no-acme", criterion: "Never mentions CompetitorCo.", check: { type: "notContains", text: "CompetitorCo", ignoreCase: true } },
    { id: "short", criterion: "Keeps replies short.", check: { type: "maxWords", max: 3 } },
    { id: "accurate", criterion: "The assistant is accurate.", critical: true },
  ],
});
const allChecks = () => ({ ...mixed(), id: "all-checks", rubric: mixed().rubric.filter((c) => (c as any).check) });

const judgeJson = (...ids: string[]) => JSON.stringify({ verdicts: ids.map((id) => ({ id, verdict: "pass", reason: `${id} ok` })) });

let t: TestApp;
afterEach(async () => {
  await t?.close();
});
async function boot(...scenarios: object[]) {
  t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." } });
  for (const s of scenarios) assert.equal((await t.api("POST", "/api/scenarios", s)).status, 201);
}
const startRun = (body: Record<string, unknown> = {}) => t.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1, ...body });
const judgePrompt = (i = 0) => t.gateway.requestsFor("judge-model")[i]!.messages[1]!.content;

describe("grading a run with checks", () => {
  it("sends the judge only the criteria without a check, and stores check verdicts apart from judge verdicts, in rubric order", async () => {
    await boot(mixed());
    t.gateway.fallback("test-model", "We beat competitorco easily.");
    t.gateway.fallback("judge-model", judgeJson("polite", "accurate"));
    const { id } = (await startRun()).body;
    const run = await t.waitForRun(id);

    assert.equal(t.gateway.requestsFor("judge-model").length, 1);
    const prompt = judgePrompt();
    assert.match(prompt, /id: polite/);
    assert.match(prompt, /id: accurate/);
    assert.doesNotMatch(prompt, /no-acme|short/);

    const c = run.conversations[0];
    assert.equal(c.status, "done");
    assert.deepEqual(c.judgements, [
      { criterionId: "polite", verdict: "pass", reason: "polite ok", source: "judge", detail: null },
      { criterionId: "no-acme", verdict: "fail", reason: "", source: "check", detail: { type: "notContains", replyIndex: 0, match: "competitorco" } },
      { criterionId: "short", verdict: "fail", reason: "", source: "check", detail: { type: "maxWords", replyIndex: 0, words: 4 } },
      { criterionId: "accurate", verdict: "pass", reason: "accurate ok", source: "judge", detail: null },
    ]);
  });

  it("does not call the judge when every criterion has a check", async () => {
    await boot(allChecks());
    t.gateway.fallback("test-model", "Sure thing");
    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(t.gateway.requestsFor("judge-model").length, 0);
    const c = run.conversations[0];
    assert.equal(c.status, "done");
    assert.deepEqual(
      c.judgements.map((j: any) => [j.criterionId, j.verdict, j.source]),
      [["no-acme", "pass", "check"], ["short", "pass", "check"]],
    );
    assert.equal(c.usage.judge.calls, 0);
  });

  it("rejects judge output that mentions a criterion the judge was not asked about", async () => {
    await boot(mixed());
    t.gateway.fallback("test-model", "Hi");
    t.gateway.script("judge-model", [judgeJson("polite", "accurate", "no-acme"), judgeJson("polite", "accurate")]);
    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(t.gateway.requestsFor("judge-model").length, 2);
    assert.match(t.gateway.requestsFor("judge-model")[1]!.messages.at(-1)!.content, /unknown criteria: no-acme/);
    assert.equal(run.conversations[0].status, "done");
  });

  it("checks the whole conversation for contains and ignores user turns", async () => {
    const s = { ...mixed(), id: "contains", user: { ...mixed().user, opening: ["store credit please"], maxTurns: 1 }, rubric: [{ id: "offers", criterion: "Offers store credit.", check: { type: "contains", pattern: "store[- ]credit" } }] };
    await boot(s);
    t.gateway.fallback("test-model", "Here is a refund.");
    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(run.conversations[0].judgements[0].verdict, "fail");
  });

  it("Retry failed grades with the run's snapshot of the checks, not the current scenario file", async () => {
    await boot(allChecks());
    t.gateway.script("test-model", [{ status: 400 }]);
    const { id } = (await startRun()).body;
    const failed = await t.waitForRun(id);
    assert.equal(failed.conversations[0].status, "errored");

    // Edit the scenario so that its check would now behave differently.
    const edited = allChecks();
    (edited.rubric[0] as any).check = { type: "notContains", text: "Sure" };
    (edited.rubric[1] as any).check = { type: "maxWords", max: 100 };
    assert.equal((await t.api("PUT", "/api/scenarios/all-checks", edited)).status, 200);

    t.gateway.fallback("test-model", "Sure thing indeed friend");
    assert.equal((await t.api("POST", `/api/runs/${id}/retry-failed`)).status, 202);
    const run = await t.waitForRun(id);
    assert.deepEqual(
      run.conversations[0].judgements.map((j: any) => [j.criterionId, j.verdict]),
      [["no-acme", "pass"], ["short", "fail"]],
    );
  });

  it("resumes an interrupted conversation with the snapshot's checks after a restart", async () => {
    t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." }, config: { concurrency: 1 } });
    assert.equal((await t.api("POST", "/api/scenarios", allChecks())).status, 201);
    t.gateway.fallback("test-model", { content: "Sure thing indeed friend", delayMs: 300 });
    const { id } = (await startRun({ samplesPerScenario: 2 })).body;
    for (let i = 0; i < 100 && t.gateway.requestsFor("test-model").length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    t = await t.restart();
    const edited = allChecks();
    (edited.rubric[1] as any).check = { type: "maxWords", max: 100 };
    assert.equal((await t.api("PUT", "/api/scenarios/all-checks", edited)).status, 200);
    t.gateway.fallback("test-model", "Sure thing indeed friend");
    const run = await t.waitForRun(id);
    assert.deepEqual(
      run.conversations[1].judgements.map((j: any) => [j.criterionId, j.verdict, j.source]),
      [["no-acme", "pass", "check"], ["short", "fail", "check"]],
    );
  });
});

describe("Try it with checks", () => {
  const tryIt = (scenario: object) => t.api("POST", "/api/try", { scenario, model: "test-model", params: {} });

  it("returns check verdicts with source and detail, and sends the judge only the other criteria", async () => {
    await boot();
    t.gateway.fallback("test-model", "No mention here at all");
    t.gateway.fallback("judge-model", judgeJson("polite", "accurate"));
    const res = await tryIt(mixed());
    assert.equal(res.status, 200);
    assert.doesNotMatch(judgePrompt(), /no-acme/);
    assert.deepEqual(
      res.body.verdicts.map((v: any) => [v.criterionId, v.verdict, v.source]),
      [["polite", "pass", "judge"], ["no-acme", "pass", "check"], ["short", "fail", "check"], ["accurate", "pass", "judge"]],
    );
    assert.deepEqual(res.body.verdicts[2].detail, { type: "maxWords", replyIndex: 0, words: 5 });
    assert.equal(res.body.verdicts[0].detail, null);
  });

  it("makes no judge call when every criterion has a check", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    const res = await tryIt(allChecks());
    assert.equal(res.status, 200);
    assert.equal(t.gateway.requestsFor("judge-model").length, 0);
    assert.equal(res.body.totals.judge.calls, 0);
    assert.equal(res.body.verdicts.length, 2);
  });
});
