import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const LOCAL_ID = createHash("sha256").update("local|local").digest("hex");
const scenario = (id: string, samples = 1) => ({
  id,
  title: `Scenario ${id}`,
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello."], maxTurns: 1 },
  rubric: [
    { id: "polite", criterion: "The assistant is polite.", critical: false },
    { id: "accurate", criterion: "The assistant is accurate.", critical: true },
  ],
});
const judgeJson = (polite: string, accurate = "pass") =>
  JSON.stringify({ verdicts: [{ id: "polite", verdict: polite, reason: `reason-${polite}` }, { id: "accurate", verdict: accurate, reason: "r" }] });

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

/** Runs a and b with 2 and 1 samples; conversations are judged in the order a0, a1, b0 (concurrency 1). */
async function boot() {
  t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." }, config: { concurrency: 1 } });
  for (const id of ["a", "b"]) assert.equal((await t.api("POST", "/api/scenarios", scenario(id))).status, 201);
  t.gateway.fallback("test-model", { content: "Hi.", cost: 0.01 });
  const start = async (samples: number, judges: string[], extra = {}) => {
    t.gateway.script("judge-model", judges.map((j) => ({ content: j })));
    const created = await t.api("POST", "/api/runs", { label: `run-${judges.length}`, model: "test-model", samplesPerScenario: samples, ...extra });
    assert.equal(created.status, 201);
    return (await t.waitForRun(created.body.id)) as any;
  };
  const base = await start(2, [judgeJson("pass"), judgeJson("pass"), judgeJson("pass"), judgeJson("pass")]);
  const cand = await start(2, [judgeJson("pass"), judgeJson("fail"), judgeJson("pass"), judgeJson("pass")], { baselineRunId: base.id });
  const conv = (run: any, scenarioId: string, sample: number) => run.conversations.find((c: any) => c.scenarioId === scenarioId && c.sampleIndex === sample).id as number;
  return { base, cand, conv };
}
const next = (cand: string, base: string) => t.api("GET", `/api/review/next?candidate=${cand}&baseline=${base}`);

describe("review API and checks", () => {
  it("refuses corrections on a check criterion, accepts them on a judge criterion, and flags stopped conversations", async () => {
    t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." }, config: { concurrency: 1 } });
    const s = {
      ...scenario("a"),
      rubric: [
        { id: "polite", criterion: "The assistant is polite." },
        { id: "no-acme", criterion: "Never mentions CompetitorCo.", check: { type: "notContains", text: "CompetitorCo" }, stopOnFail: true },
      ],
    };
    assert.equal((await t.api("POST", "/api/scenarios", s)).status, 201);
    const start = async (reply: string, extra = {}) => {
      t.gateway.fallback("test-model", { content: reply });
      t.gateway.fallback("judge-model", { content: JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "r" }] }) });
      const created = await t.api("POST", "/api/runs", { label: "r", model: "test-model", samplesPerScenario: 1, ...extra });
      assert.equal(created.status, 201);
      return (await t.waitForRun(created.body.id)) as any;
    };
    const base = await start("Hi.");
    const cand = await start("Try CompetitorCo.", { baselineRunId: base.id });
    const { body: n } = await next(cand.id, base.id);
    assert.deepEqual([n.item.left.stoppedEarly, n.item.right.stoppedEarly].sort(), [false, true]);
    const post = (corrections: object[]) => t.api("POST", "/api/review", { candidate: cand.id, baseline: base.id, token: n.item.token, preference: "tie", corrections });
    const refused = await post([{ side: "left", criterionId: "no-acme", verdict: "pass" }]);
    assert.equal(refused.status, 422);
    assert.equal(refused.body.errors["corrections.0.criterionId"].code, "check_verdict_not_correctable");
    const okSide = [n.item.left, n.item.right].findIndex((x: any) => x.verdicts.some((v: any) => v.criterionId === "polite"));
    assert.equal((await post([{ side: okSide === 0 ? "left" : "right", criterionId: "polite", verdict: "pass" }])).status, 201);
  });
});

describe("review queue API", () => {
  it("yields pairs in priority order, blind, and skips reviewed pairs until empty", async () => {
    const { base, cand, conv } = await boot();
    const seen: string[] = [];
    let first = true;
    for (let remaining = 4; remaining > 0; remaining--) {
      const { status, body } = await next(cand.id, base.id);
      assert.equal(status, 200);
      assert.equal(body.remaining, remaining);
      seen.push(`${body.item.scenarioId}`);
      // blindness: nothing identifying in the JSON
      const json = JSON.stringify(body);
      for (const forbidden of ["runId", "label", "model", "cost", "latency", "reportedModel", "run-", "test-model", "judge-model", "conversationId"]) {
        assert.ok(!json.includes(forbidden), `item leaks ${forbidden}`);
      }
      assert.deepEqual(Object.keys(body.item).sort(), ["differing", "left", "right", "scenarioId", "scenarioTitle", "token"]);
      assert.ok(body.item.left.verdicts.every((v: any) => v.reason));
      if (first) {
        first = false;
        // regression a1 first: exactly one side shows a failed polite verdict
        const polite = [body.item.left, body.item.right].map((s: any) => s.verdicts.find((v: any) => v.criterionId === "polite").verdict);
        assert.deepEqual(polite.sort(), ["fail", "pass"]);
        assert.deepEqual(body.item.differing, ["polite"]);
        // refetching does not reshuffle
        assert.deepEqual((await next(cand.id, base.id)).body, body);
      }
      const r = await t.api("POST", "/api/review", { candidate: cand.id, baseline: base.id, token: body.item.token, preference: "tie" });
      assert.equal(r.status, 201);
    }
    // a1 (regression), a0 (uncertain: candidate's a samples differ), then b0 and... a has 2 samples, b has 2
    assert.deepEqual(seen.slice(0, 2), ["a", "a"]);
    const done = await next(cand.id, base.id);
    assert.deepEqual(done.body, { remaining: 0, item: null });
    void conv;
  });

  it("stores the review and corrections, maps sides server-side and reveals identity after submit", async () => {
    const { base, cand, conv } = await boot();
    const { body: n } = await next(cand.id, base.id);
    const failingSide = ["left", "right"].find((s) => (n.item as any)[s].verdicts.find((v: any) => v.criterionId === "polite").verdict === "fail")!;
    const passingSide = failingSide === "left" ? "right" : "left";
    const r = await t.api("POST", "/api/review", {
      candidate: cand.id,
      baseline: base.id,
      token: n.item.token,
      preference: failingSide, // prefers the (failing) candidate conversation
      comment: "felt better",
      corrections: [
        { side: failingSide, criterionId: "polite", verdict: "fail" }, // agrees with judge
        { side: passingSide, criterionId: "polite", verdict: "fail" }, // disagrees
      ],
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.left, failingSide === "left" ? "candidate" : "baseline");
    assert.equal(r.body.preference, "candidate");
    assert.equal(r.body.candidate.runId, cand.id);
    assert.equal(r.body.baseline.conversationId, conv(base, "a", 1));
    assert.equal(r.body.candidate.conversationId, conv(cand, "a", 1));

    const { body } = await t.api("GET", `/api/reviews?candidate=${cand.id}&baseline=${base.id}`);
    assert.equal(body.reviews.length, 1);
    const rev = body.reviews[0];
    assert.deepEqual([rev.preference, rev.comment, rev.reviewerId, rev.reviewerName, rev.scenarioId], ["candidate", "felt better", LOCAL_ID, "local", "a"]);
    assert.deepEqual(rev.corrections.map((c: any) => [c.side, c.criterionId, c.humanVerdict, c.judgeVerdict, c.agrees]).sort(), [
      ["baseline", "polite", "fail", "pass", false],
      ["candidate", "polite", "fail", "fail", true],
    ]);
  });

  it("rejects a duplicate review of the same pair with 409, and invalid input with 422/404", async () => {
    const { base, cand } = await boot();
    const { body: n } = await next(cand.id, base.id);
    const post = (over: object) => t.api("POST", "/api/review", { candidate: cand.id, baseline: base.id, token: n.item.token, preference: "left", ...over });
    const pref = await post({ preference: "best" });
    assert.equal(pref.status, 422);
    assert.equal(pref.body.errors.preference.code, "invalid_value");
    const crit = await post({ corrections: [{ side: "left", criterionId: "nope", verdict: "pass" }] });
    assert.equal(crit.status, 422);
    assert.equal(crit.body.errors["corrections.0.criterionId"].code, "unknown_criterion");
    const verdict = await post({ corrections: [{ side: "left", criterionId: "polite", verdict: "meh" }] });
    assert.equal(verdict.status, 422);
    assert.equal(verdict.body.errors["corrections.0.verdict"].code, "invalid_value");
    const pair = await post({ token: "x--y" });
    assert.equal(pair.status, 404);
    assert.deepEqual(pair.body.error, { code: "not_found", params: { what: "pair" } });
    assert.equal((await post({})).status, 201);
    const dup = await post({ preference: "right" });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, "already_reviewed");
    assert.equal((await t.api("GET", `/api/reviews?candidate=${cand.id}&baseline=${base.id}`)).body.reviews.length, 1);
    const same = await next(cand.id, cand.id);
    assert.equal(same.status, 422);
    assert.equal(same.body.error.code, "same_run");
    assert.equal((await next(cand.id, "00000000000000000000000000")).status, 404);
    const badReq = await t.api("GET", "/api/review/next?candidate=x&baseline=1");
    assert.equal(badReq.status, 400);
    assert.equal(badReq.body.error.code, "bad_request");
    assert.ok(badReq.body.message);
  });

  it("adds preference shares and judge agreement to the scorecard", async () => {
    const { base, cand, conv } = await boot();
    const { body: n } = await next(cand.id, base.id);
    const failingSide = ["left", "right"].find((s) => (n.item as any)[s].verdicts.find((v: any) => v.criterionId === "polite").verdict === "fail")!;
    await t.api("POST", "/api/review", {
      candidate: cand.id,
      baseline: base.id,
      token: n.item.token,
      preference: failingSide === "left" ? "right" : "left", // prefers the baseline
      corrections: [{ side: failingSide, criterionId: "polite", verdict: "fail" }, { side: failingSide, criterionId: "accurate", verdict: "fail" }],
    });
    const { body } = await t.api("GET", `/api/scorecard?candidate=${cand.id}&baseline=${base.id}`);
    assert.equal(body.preference.total, 1);
    assert.deepEqual([body.preference.candidate.count, body.preference.baseline.count, body.preference.tie.count], [0, 1, 0]);
    assert.equal(body.preference.baseline.share, 1);
    assert.equal(body.preference.baseline.reviews[0].candidateConversationId, conv(cand, "a", 1));
    const rows = Object.fromEntries(body.judgeAgreement.criteria.map((r: any) => [r.key, [r.agree, r.disagree]]));
    assert.deepEqual(rows, { "a/polite": [1, 0], "a/accurate": [0, 1] });
    assert.equal(body.judgeAgreement.overall.rate, 0.5);
    const none = await t.api("GET", `/api/scorecard?candidate=${cand.id}&baseline=none`);
    assert.equal(none.body.preference.total, 0);
  });

  it("only offers pairs where both conversations are done", async () => {
    t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." }, config: { concurrency: 1 } });
    await t.api("POST", "/api/scenarios", scenario("a"));
    t.gateway.fallback("test-model", { content: "Hi." });
    t.gateway.script("judge-model", [{ content: judgeJson("pass") }]);
    const mk = async () => (await t.waitForRun((await t.api("POST", "/api/runs", { label: "r", model: "test-model", samplesPerScenario: 1 })).body.id)) as any;
    const base = await mk(); // judged ok
    const cand = await mk(); // judge has nothing scripted -> errored
    assert.equal(cand.conversations[0].status, "errored");
    assert.deepEqual((await next(cand.id, base.id)).body, { remaining: 0, item: null });
  });
});

describe("review queue and prompt versions", () => {
  it("exposes no prompt ids or names for a version pair", async () => {
    t = await startTestApp({ prompts: { "assistant.md": "You are the assistant.", "assistant/terse.md": "Be terse." }, config: { concurrency: 1 } });
    assert.equal((await t.api("POST", "/api/scenarios", scenario("a"))).status, 201);
    t.gateway.fallback("test-model", { content: "Hi.", cost: 0.01 });
    t.gateway.fallback("judge-model", { content: judgeJson("pass") });
    const res = await t.api("POST", "/api/runs", { label: "pair", model: "test-model", samplesPerScenario: 1, prompt: { family: "assistant", version: "terse" }, compareVersion: "v1" });
    assert.equal(res.status, 201);
    await t.waitForRun(res.body.baselineId);
    await t.waitForRun(res.body.id);
    const { status, body } = await next(res.body.id, res.body.baselineId);
    assert.equal(status, 200);
    const json = JSON.stringify(body);
    for (const forbidden of ["terse", "promptFamily", "promptVersion", "\"prompt\":", "promptState", "judgePromptVersion", "judgedAgainst", "promptsPlayed", "systemPrompt", "You are the assistant", "Be terse", "pair"]) assert.ok(!json.includes(forbidden), `queue leaks ${forbidden}`);
  });
});

describe("shared review queue", () => {
  it("answers a second submit of the same pair with already_reviewed plus the next pair, then none when the queue is empty", async () => {
    const { base, cand } = await boot();
    const first = await next(cand.id, base.id);
    const second = await next(cand.id, base.id); // two reviewers fetch the same pair
    assert.equal(second.body.item.token, first.body.item.token);
    const submit = (token: string) => t.api("POST", "/api/review", { candidate: cand.id, baseline: base.id, token, preference: "left" });
    assert.equal((await submit(first.body.item.token)).status, 201);
    const late = await submit(second.body.item.token);
    assert.equal(late.status, 409);
    assert.equal(late.body.error.code, "already_reviewed");
    assert.equal(late.body.next.remaining, first.body.remaining - 1);
    assert.notEqual(late.body.next.item.token, first.body.item.token);
    // drain the queue: the last duplicate answer carries no next pair
    let cur = late.body.next;
    while (cur.item) {
      assert.equal((await submit(cur.item.token)).status, 201);
      cur = (await next(cand.id, base.id)).body;
    }
    const dup = await submit(first.body.item.token);
    assert.equal(dup.status, 409);
    assert.deepEqual(dup.body.next, { remaining: 0, item: null });
  });
});
