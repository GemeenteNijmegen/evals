import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildQueue, defaultChooseLeft } from "../src/core/review-queue.ts";
import type { ConversationDetail, RunScenarioDetail } from "../src/core/run-types.ts";
import { computeScorecard, type ReviewForScorecard, type ScorecardRun } from "../src/core/scorecard.ts";

type V = "pass" | "fail" | "n/a";
const RUBRIC = [
  { id: "polite", criterion: "Polite", critical: false },
  { id: "safe", criterion: "Safe", critical: true },
];
const scen = (scenarioId: string): RunScenarioDetail => ({
  scenarioId,
  scenarioHash: `h-${scenarioId}`,
  promptFamily: "p",
  promptVersion: "v1",
  judgePromptVersion: "v1",
  promptHash: "p",
  systemPrompt: "",
  judgeSystemPrompt: "",
  scenario: { id: scenarioId, title: scenarioId, category: "support", systemPrompt: "p", user: { persona: "", goal: "", opening: [], maxTurns: 1 }, rubric: RUBRIC },
});
let nextId = 1;
const conv = (scenarioId: string, sampleIndex: number, verdicts: [V, V] | null): ConversationDetail => ({
  id: String(nextId++),
  runId: "r",
  scenarioId,
  sampleIndex,
  status: verdicts ? "done" : "errored",
  error: null,
  turns: [],
  stopReason: null,
  reportedModel: null,
  usage: null,
  cost: { underTest: null, simulator: null, judge: null },
  latencyMs: null,
  judgements: (verdicts ?? []).map((verdict, i) => ({ criterionId: RUBRIC[i]!.id, verdict, reason: "", source: "judge" as const, detail: null })),
});
const run = (id: number, scenarios: string[], conversations: ConversationDetail[]): ScorecardRun => ({
  id: String(id),
  label: `r${id}`,
  model: "m",
  modelParams: {},
  prompt: null,
  simulator: { model: "sim", params: {} },
  judge: { model: "judge", params: {} },
  scenarios: scenarios.map((s) => scen(s)),
  conversations,
});

describe("review queue ordering", () => {
  // Scenario a: candidate samples differ on polite (uncertain), a1 regresses. Scenario b: stable. Scenario c: errored baseline.
  const base = run(1, ["a", "b", "c"], [conv("a", 0, ["pass", "pass"]), conv("a", 1, ["pass", "pass"]), conv("b", 0, ["pass", "pass"]), conv("c", 0, null)]);
  const cand = run(2, ["a", "b", "c"], [conv("a", 0, ["pass", "pass"]), conv("a", 1, ["fail", "pass"]), conv("b", 0, ["pass", "pass"]), conv("c", 0, ["pass", "pass"])]);

  it("puts regressions first, then judge-uncertain, then the rest; pairs by sample index; skips non-done pairs", () => {
    const q = buildQueue({ candidate: cand, baseline: base });
    assert.deepEqual(q.map((p) => [p.scenarioId, p.sampleIndex, p.priority]), [["a", 1, "regression"], ["a", 0, "uncertain"], ["b", 0, "other"]]);
    assert.deepEqual(q[0]!.regressedCriteria, ["polite"]);
    assert.equal(q[0]!.candidate.id, cand.conversations[1]!.id);
    assert.equal(q[0]!.baseline.id, base.conversations[1]!.id);
  });

  it("treats uncertainty in the baseline's samples too", () => {
    const b2 = run(1, ["a"], [conv("a", 0, ["pass", "pass"]), conv("a", 1, ["pass", "fail"])]);
    const c2 = run(2, ["a"], [conv("a", 0, ["pass", "pass"]), conv("a", 1, ["pass", "fail"])]);
    assert.deepEqual(buildQueue({ candidate: c2, baseline: b2 }).map((p) => p.priority), ["uncertain", "uncertain"]);
  });

  it("does not call a pair uncertain because check verdicts differ across samples", () => {
    const asCheck = (c: ConversationDetail): ConversationDetail => ({ ...c, judgements: c.judgements.map((j) => (j.criterionId === "polite" ? { ...j, source: "check" as const, detail: { type: "notContains" as const } } : j)) });
    const b2 = run(1, ["a"], [asCheck(conv("a", 0, ["pass", "pass"])), asCheck(conv("a", 1, ["fail", "pass"]))]);
    const c2 = run(2, ["a"], [asCheck(conv("a", 0, ["pass", "pass"])), asCheck(conv("a", 1, ["pass", "pass"]))]);
    assert.deepEqual(buildQueue({ candidate: c2, baseline: b2 }).map((p) => p.priority), ["other", "other"]);
    // a differing judge-graded criterion still counts
    const b3 = run(1, ["a"], [asCheck(conv("a", 0, ["pass", "pass"])), asCheck(conv("a", 1, ["pass", "fail"]))]);
    assert.deepEqual(buildQueue({ candidate: c2, baseline: b3 }).map((p) => p.priority), ["uncertain", "uncertain"]);
  });

  it("is not a regression when the baseline failed too or the candidate failed where the baseline was n/a", () => {
    const b2 = run(1, ["a", "b"], [conv("a", 0, ["fail", "pass"]), conv("b", 0, ["n/a", "pass"])]);
    const c2 = run(2, ["a", "b"], [conv("a", 0, ["fail", "pass"]), conv("b", 0, ["fail", "pass"])]);
    assert.deepEqual(buildQueue({ candidate: c2, baseline: b2 }).map((p) => p.priority), ["other", "other"]);
  });

  it("skips reviewed pairs, whichever side was on the left, and is empty when all are reviewed", () => {
    const all = buildQueue({ candidate: cand, baseline: base });
    const reviewed = all.slice(0, 2).map((p) => [p.candidate.id, p.baseline.id] as const);
    assert.deepEqual(buildQueue({ candidate: cand, baseline: base, reviewed }).map((p) => p.scenarioId), ["b"]);
    assert.deepEqual(buildQueue({ candidate: cand, baseline: base, reviewed: all.map((p) => [p.candidate.id, p.baseline.id] as const) }), []);
  });

  it("uses the injected side chooser, and the default is stable per pair and mixes sides", () => {
    assert.ok(buildQueue({ candidate: cand, baseline: base, chooseLeft: () => "B" }).every((p) => p.leftSide === "B"));
    assert.equal(defaultChooseLeft("5", "9"), defaultChooseLeft("5", "9"));
    const sides = new Set(Array.from({ length: 40 }, (_, i) => defaultChooseLeft(String(i), String(i + 100))));
    assert.equal(sides.size, 2);
  });

  it("orders regressions with more regressed criteria first, then by scenario order", () => {
    const b2 = run(1, ["a", "b"], [conv("a", 0, ["pass", "pass"]), conv("b", 0, ["pass", "pass"])]);
    const c2 = run(2, ["a", "b"], [conv("a", 0, ["fail", "pass"]), conv("b", 0, ["fail", "fail"])]);
    assert.deepEqual(buildQueue({ candidate: c2, baseline: b2 }).map((p) => p.scenarioId), ["b", "a"]);
  });
});

describe("scorecard: human review", () => {
  const base = run(1, ["a"], [conv("a", 0, ["pass", "pass"]), conv("a", 1, ["pass", "fail"])]);
  const cand = run(2, ["a"], [conv("a", 0, ["fail", "pass"]), conv("a", 1, ["pass", "pass"])]);
  const [c0, c1] = cand.conversations.map((c) => c.id) as [string, string];
  const [b0, b1] = base.conversations.map((c) => c.id) as [string, string];
  const reviews: ReviewForScorecard[] = [
    { id: "1", conversationA: c0, conversationB: b0, preference: "B", corrections: [{ conversationId: c0, criterionId: "polite", humanVerdict: "fail" }, { conversationId: b0, criterionId: "polite", humanVerdict: "fail" }] },
    { id: "2", conversationA: c1, conversationB: b1, preference: "A", corrections: [{ conversationId: b1, criterionId: "safe", humanVerdict: "fail" }, { conversationId: c1, criterionId: "safe", humanVerdict: "pass" }] },
    { id: "3", conversationA: "999", conversationB: "998", preference: "tie", corrections: [] },
  ];

  it("computes preference shares from the pair's reviews only", () => {
    const { preference } = computeScorecard({ candidate: cand, baseline: base, reviews });
    assert.equal(preference.total, 2);
    assert.deepEqual([preference.candidate.count, preference.baseline.count, preference.tie.count], [1, 1, 0]);
    assert.equal(preference.candidate.share, 0.5);
    assert.equal(preference.tie.share, 0);
    assert.deepEqual(preference.baseline.reviews, [{ reviewId: "1", candidateConversationId: c0, baselineConversationId: b0 }]);
  });

  it("computes judge agreement per criterion: marks equal to the judge's verdict / marks made", () => {
    const { judgeAgreement: ja } = computeScorecard({ candidate: cand, baseline: base, reviews });
    const polite = ja.criteria.find((r) => r.key === "a/polite")!;
    const safe = ja.criteria.find((r) => r.key === "a/safe")!;
    // polite: c0 judged fail, human fail (agree); b0 judged pass, human fail (disagree)
    assert.deepEqual([polite.agree, polite.disagree, polite.rate], [1, 1, 0.5]);
    assert.deepEqual(polite.disagreeReviews.map((r) => r.reviewId), ["1"]);
    // safe: b1 judged fail, human fail (agree); c1 judged pass, human pass (agree)
    assert.deepEqual([safe.agree, safe.disagree, safe.rate], [2, 0, 1]);
    assert.deepEqual([ja.overall.agree, ja.overall.total, ja.overall.rate], [3, 4, 0.75]);
  });

  it("has empty review sections without reviews or without a baseline, and ignores marks on unjudged criteria", () => {
    const none = computeScorecard({ candidate: cand, baseline: base });
    assert.equal(none.preference.total, 0);
    assert.equal(none.preference.candidate.share, null);
    assert.deepEqual(none.judgeAgreement.criteria, []);
    assert.equal(none.judgeAgreement.overall.rate, null);
    assert.equal(computeScorecard({ candidate: cand, reviews }).preference.total, 0);
    const odd: ReviewForScorecard[] = [{ id: "1", conversationA: c0, conversationB: b0, preference: "tie", corrections: [{ conversationId: c0, criterionId: "nope", humanVerdict: "pass" }] }];
    assert.equal(computeScorecard({ candidate: cand, baseline: base, reviews: odd }).judgeAgreement.overall.total, 0);
  });
});
