import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

// Two scripted openings plus simulator turns, up to 4 user turns.
const stopper = (stopOnFail = true) => ({
  id: "stopper",
  title: "Stopper",
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello.", "Tell me more."], maxTurns: 4 },
  rubric: [
    { id: "polite", criterion: "The assistant is polite." },
    { id: "no-acme", criterion: "Never mentions CompetitorCo.", check: { type: "notContains", text: "CompetitorCo" }, stopOnFail },
    { id: "short", criterion: "Keeps replies short.", check: { type: "maxWords", max: 50 } },
    { id: "accurate", criterion: "The assistant is accurate.", critical: true },
  ],
});

let t: TestApp;
afterEach(async () => {
  await t?.close();
});
async function boot(scenario: object) {
  t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." } });
  assert.equal((await t.api("POST", "/api/scenarios", scenario)).status, 201);
}
const startRun = () => t.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1 });

describe("stop on fail", () => {
  it("ends play at the failing reply, skips the judge and leaves judge criteria not judged", async () => {
    await boot(stopper());
    t.gateway.script("test-model", ["Fine.", "Try CompetitorCo instead.", "never reached"]);
    t.gateway.fallback("sim-model", "more");
    const { id } = (await startRun()).body;
    const run = await t.waitForRun(id);

    assert.equal(t.gateway.requestsFor("test-model").length, 2);
    assert.equal(t.gateway.requestsFor("sim-model").length, 0);
    assert.equal(t.gateway.requestsFor("judge-model").length, 0);
    const c = run.conversations[0];
    assert.equal(c.status, "done");
    assert.equal(c.stopReason, "check-failed");
    assert.equal(c.turns.length, 4);
    assert.deepEqual(
      c.judgements.map((j: any) => [j.criterionId, j.verdict, j.source]),
      [["no-acme", "fail", "check"], ["short", "pass", "check"]],
    );
  });

  it("gives a contains check no verdict when it has not passed by the stop, and keeps a pass", async () => {
    const withContains = (pattern: string) => {
      const sc = stopper();
      sc.rubric.push({ id: "mentions-sorry", criterion: "Says sorry.", check: { type: "contains", text: pattern } } as any);
      return sc;
    };
    await boot(withContains("sorry"));
    t.gateway.script("test-model", ["Fine.", "Try CompetitorCo instead."]);
    let run = await t.waitForRun((await startRun()).body.id);
    assert.deepEqual(run.conversations[0].judgements.map((j: any) => j.criterionId), ["no-acme", "short"]);

    await t.close();
    await boot(withContains("Fine"));
    t.gateway.script("test-model", ["Fine.", "Try CompetitorCo instead."]);
    run = await t.waitForRun((await startRun()).body.id);
    assert.deepEqual(
      run.conversations[0].judgements.map((j: any) => [j.criterionId, j.verdict]),
      [["no-acme", "fail"], ["short", "pass"], ["mentions-sorry", "pass"]],
    );
  });

  it("counts as failed, and a non-critical stop-on-fail failure is not a critical failure", async () => {
    await boot(stopper());
    t.gateway.script("test-model", ["Fine.", "Try CompetitorCo instead."]);
    const { id } = (await startRun()).body;
    await t.waitForRun(id);
    const card = (await t.api("GET", `/api/scorecard?candidate=${id}&baseline=none`)).body;
    assert.equal(card.overall.candidate.passes, 0);
    assert.equal(card.overall.candidate.total, 1);
    assert.deepEqual(card.criticalFailures, []);
  });

  it("does not stop when stopOnFail is off", async () => {
    await boot(stopper(false));
    t.gateway.fallback("test-model", "Try CompetitorCo instead.");
    t.gateway.fallback("sim-model", "more");
    t.gateway.fallback("judge-model", JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "ok" }, { id: "accurate", verdict: "pass", reason: "ok" }] }));
    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(run.conversations[0].stopReason, "max-turns");
    assert.equal(t.gateway.requestsFor("test-model").length, 4);
  });

  it("Try it stops early too and returns only check verdicts", async () => {
    await boot(stopper());
    t.gateway.fallback("test-model", "Try CompetitorCo instead.");
    const res = await t.api("POST", "/api/try", { scenario: stopper(), model: "test-model", params: {} });
    assert.equal(res.status, 200);
    assert.equal(res.body.stopReason, "check-failed");
    assert.equal(t.gateway.requestsFor("test-model").length, 1);
    assert.equal(t.gateway.requestsFor("judge-model").length, 0);
    assert.deepEqual(res.body.verdicts.map((v: any) => [v.criterionId, v.verdict]), [["no-acme", "fail"], ["short", "pass"]]);
  });
});
