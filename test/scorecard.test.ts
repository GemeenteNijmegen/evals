import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationDetail, RunScenarioDetail } from "../src/core/run-types.ts";
import { computeScorecard, IncomparableRunsError, type ReviewForScorecard, type ScorecardRun } from "../src/core/scorecard.ts";

type V = "pass" | "fail" | "n/a";
const RUBRIC = [
  { id: "polite", criterion: "Polite", critical: false },
  { id: "safe", criterion: "Safe", critical: true },
];
const scen = (scenarioId: string, category = "support", hash = `h-${scenarioId}`, prompt: { hash?: string; judge?: string } = {}): RunScenarioDetail => ({
  scenarioId,
  scenarioHash: hash,
  promptFamily: "p",
  promptVersion: "v1",
  judgePromptVersion: "v1",
  promptHash: prompt.hash ?? "p",
  systemPrompt: "",
  judgeSystemPrompt: prompt.judge ?? "",
  scenario: { id: scenarioId, title: scenarioId, category, systemPrompt: "p", user: { persona: "", goal: "", opening: [], maxTurns: 1 }, rubric: RUBRIC },
});
const zero = { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 };
let nextId = 1;
const conv = (scenarioId: string, verdicts: [V, V] | null, over: Partial<ConversationDetail> = {}): ConversationDetail => ({
  id: String(nextId++),
  runId: "r",
  scenarioId,
  sampleIndex: 0,
  status: verdicts ? "done" : "errored",
  error: null,
  turns: [],
  stopReason: null,
  reportedModel: null,
  usage: { underTest: { ...zero, totalTokens: 10 }, simulator: { ...zero, totalTokens: 3 }, judge: { ...zero, totalTokens: 2 } },
  cost: { underTest: 1, simulator: 0.1, judge: 0.2 },
  latencyMs: 100,
  judgements: (verdicts ?? []).map((verdict, i) => ({ criterionId: RUBRIC[i]!.id, verdict, reason: "", source: "judge" as const, detail: null })),
  ...over,
});
const run = (id: number, scenarios: RunScenarioDetail[], conversations: ConversationDetail[], over: Partial<ScorecardRun> = {}): ScorecardRun => ({
  id: String(id),
  label: `run ${id}`,
  model: "m",
  modelParams: {},
  prompt: null,
  simulator: { model: "sim", params: {} },
  judge: { model: "judge", params: {} },
  scenarios,
  conversations,
  ...over,
});

describe("scorecard: pass-rate definitions", () => {
  const cases: { name: string; verdicts: [V, V][]; passes: number; total: number; polite: [number, number] }[] = [
    { name: "all pass", verdicts: [["pass", "pass"], ["pass", "pass"]], passes: 2, total: 2, polite: [2, 2] },
    { name: "n/a is excluded from criterion denominators and does not fail", verdicts: [["n/a", "pass"], ["pass", "pass"], ["fail", "pass"]], passes: 2, total: 3, polite: [1, 2] },
    { name: "a non-critical failure fails the conversation", verdicts: [["fail", "pass"], ["pass", "pass"]], passes: 1, total: 2, polite: [1, 2] },
    { name: "a critical failure fails the conversation", verdicts: [["pass", "fail"], ["pass", "pass"]], passes: 1, total: 2, polite: [2, 2] },
    { name: "all n/a counts as passing, with no rate for the criterion", verdicts: [["n/a", "n/a"]], passes: 1, total: 1, polite: [0, 0] },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const card = computeScorecard({ candidate: run(1, [scen("a")], c.verdicts.map((v) => conv("a", v))) });
      assert.deepEqual([card.overall.candidate.passes, card.overall.candidate.total], [c.passes, c.total]);
      const polite = card.criteria.find((r) => r.key === "a/polite")!.candidate;
      assert.deepEqual([polite.passes, polite.total], c.polite);
      assert.equal(polite.rate, c.polite[1] ? c.polite[0] / c.polite[1] : null);
    });
  }

  it("excludes errored conversations from every rate and counts them per run", () => {
    const errored = conv("a", null);
    const card = computeScorecard({ candidate: run(1, [scen("a")], [conv("a", ["pass", "pass"]), errored]) });
    assert.equal(card.overall.candidate.total, 1);
    assert.deepEqual(card.candidate.errored, { count: 1, conversationIds: [errored.id] });
  });

  it("lists the conversations behind every number", () => {
    const [p, f, na] = [conv("a", ["pass", "pass"]), conv("a", ["fail", "pass"]), conv("a", ["n/a", "pass"])];
    const card = computeScorecard({ candidate: run(1, [scen("a")], [p, f, na]) });
    assert.deepEqual(card.overall.candidate.passIds, [p.id, na.id]);
    assert.deepEqual(card.overall.candidate.failIds, [f.id]);
    const polite = card.criteria.find((r) => r.key === "a/polite")!.candidate;
    assert.deepEqual([polite.passIds, polite.failIds], [[p.id], [f.id]]);
  });

  it("breaks down by category and by criterion per scenario", () => {
    const cs = [conv("a", ["pass", "pass"]), conv("b", ["fail", "pass"]), conv("c", ["pass", "pass"])];
    const card = computeScorecard({ candidate: run(1, [scen("a", "x"), scen("b", "x"), scen("c", "y")], cs) });
    const cat = Object.fromEntries(card.categories.map((r) => [r.key, [r.candidate.passes, r.candidate.total]]));
    assert.deepEqual(cat, { x: [1, 2], y: [1, 1] });
    assert.equal(card.criteria.length, 6); // 3 scenarios x 2 criteria, not merged across scenarios
  });
});

describe("scorecard: comparison", () => {
  it("computes delta and orders regressions first by size of the drop", () => {
    const base = run(1, [scen("a", "x"), scen("b", "y"), scen("c", "z")], [
      ...[1, 2].map(() => conv("a", ["pass", "pass"])),
      ...[1, 2].map(() => conv("b", ["pass", "pass"])),
      ...[1, 2].map(() => conv("c", ["pass", "pass"])),
    ]);
    const cand = run(2, base.scenarios, [
      conv("a", ["pass", "pass"]), conv("a", ["pass", "pass"]), // unchanged
      conv("b", ["fail", "pass"]), conv("b", ["pass", "pass"]), // -50%
      conv("c", ["fail", "pass"]), conv("c", ["fail", "pass"]), // -100%
    ]);
    const card = computeScorecard({ candidate: cand, baseline: base });
    assert.deepEqual(card.categories.map((r) => r.key), ["z", "y", "x"]);
    assert.deepEqual(card.categories.map((r) => r.regression), [true, true, false]);
    assert.equal(card.categories[0]!.delta, -1);
    assert.equal(card.overall.delta, -0.5);
    assert.equal(card.overall.regression, true);
    assert.deepEqual(card.criteria.filter((r) => r.regression).map((r) => r.key), ["c/polite", "b/polite"]);
    assert.equal(card.criteria[2]!.regression, false);
  });

  it("an improvement is not a regression", () => {
    const base = run(1, [scen("a")], [conv("a", ["fail", "pass"])]);
    const cand = run(2, [scen("a")], [conv("a", ["pass", "pass"])]);
    const card = computeScorecard({ candidate: cand, baseline: base });
    assert.equal(card.overall.delta, 1);
    assert.equal(card.overall.regression, false);
  });

  it("highlights candidate critical failures with conversation ids, regardless of the baseline", () => {
    const bad = conv("a", ["pass", "fail"]);
    const base = run(1, [scen("a")], [conv("a", ["pass", "fail"])]); // equally bad before
    const card = computeScorecard({ candidate: run(2, [scen("a"), scen("only")], [bad, conv("only", ["pass", "fail"])]), baseline: base });
    assert.deepEqual(card.criticalFailures.map((f) => [f.scenarioId, f.criterionId, f.conversationIds.length]), [["a", "safe", 1], ["only", "safe", 1]]);
    assert.equal(card.criticalFailures[0]!.conversationIds[0], bad.id);
    assert.equal(card.overall.regression, false);
  });

  it("warns about differing scenario hashes and excludes scenarios present in only one run", () => {
    const base = run(1, [scen("a", "x", "old"), scen("same"), scen("gone")], [conv("a", ["pass", "pass"]), conv("same", ["pass", "pass"]), conv("gone", ["fail", "pass"])]);
    const cand = run(2, [scen("a", "x", "new"), scen("same"), scen("fresh")], [conv("a", ["pass", "pass"]), conv("same", ["pass", "pass"]), conv("fresh", ["fail", "pass"])]);
    const card = computeScorecard({ candidate: cand, baseline: base });
    assert.deepEqual(card.scenarioVersions, {
      differing: [{ scenarioId: "a", candidateHash: "new", baselineHash: "old" }],
      candidateOnly: ["fresh"],
      baselineOnly: ["gone"],
    });
    assert.equal(card.overall.candidate.total, 2);
    assert.equal(card.overall.baseline!.total, 2);
    assert.ok(!card.criteria.some((r) => r.scenarioId === "fresh" || r.scenarioId === "gone"));
  });

  describe("prompt and model warnings", () => {
    const pass = (id: string) => conv(id, ["pass", "pass"]);
    const warn = (cand: ScorecardRun, base: ScorecardRun) => {
      const card = computeScorecard({ candidate: cand, baseline: base });
      return { versions: card.scenarioVersions.differing, judge: card.judgePrompts.differing, both: card.modelAndPrompt };
    };

    it("raises no warning when only the prompt differs", () => {
      const w = warn(run(2, [scen("a", "support", "h", { hash: "h2" })], [pass("a")]), run(1, [scen("a", "support", "h", { hash: "h1" })], [pass("a")]));
      assert.deepEqual(w, { versions: [], judge: [], both: null });
    });

    it("scenario version warning looks at the scenario hash only", () => {
      const w = warn(run(2, [scen("a", "support", "new", { hash: "h2" })], [pass("a")]), run(1, [scen("a", "support", "old", { hash: "h1" })], [pass("a")]));
      assert.deepEqual(w.versions, [{ scenarioId: "a", candidateHash: "new", baselineHash: "old" }]);
    });

    it("warns when the judge graded against different prompts (shared scenarios only)", () => {
      const cand = run(2, [scen("a", "support", "h", { judge: "edited" }), scen("same"), scen("fresh", "support", "h", { judge: "x" })], [pass("a"), pass("same"), pass("fresh")]);
      const base = run(1, [scen("a", "support", "h", { judge: "orig" }), scen("same"), scen("gone", "support", "h", { judge: "y" })], [pass("a"), pass("same"), pass("gone")]);
      assert.deepEqual(warn(cand, base).judge, [{ scenarioId: "a", candidateHash: "edited", baselineHash: "orig" }].map(({ scenarioId }) => ({ scenarioId })));
    });

    it("warns when the model alias and the prompt both differ", () => {
      const cand = run(2, [scen("a", "support", "h", { hash: "h2" }), scen("b")], [pass("a"), pass("b")], { model: "other" });
      const base = run(1, [scen("a", "support", "h", { hash: "h1" }), scen("b")], [pass("a"), pass("b")]);
      assert.deepEqual(warn(cand, base).both, { candidateModel: "other", baselineModel: "m", promptScenarioIds: ["a"] });
    });

    it("warns when the model params and the prompt both differ", () => {
      const cand = run(2, [scen("a", "support", "h", { hash: "h2" })], [pass("a")], { modelParams: { temperature: 1 } });
      const base = run(1, [scen("a", "support", "h", { hash: "h1" })], [pass("a")]);
      assert.deepEqual(warn(cand, base).both?.promptScenarioIds, ["a"]);
    });

    it("does not warn about model-only differences, or prompt differences in scenarios only one run has", () => {
      const modelOnly = warn(run(2, [scen("a")], [pass("a")], { model: "other" }), run(1, [scen("a")], [pass("a")]));
      assert.equal(modelOnly.both, null);
      const unshared = warn(run(2, [scen("a"), scen("n", "support", "h", { hash: "v" })], [pass("a")], { model: "other" }), run(1, [scen("a"), scen("o", "support", "h", { hash: "w" })], [pass("a")]));
      assert.equal(unshared.both, null);
    });

    it("candidate-only scorecards have no warnings", () => {
      const card = computeScorecard({ candidate: run(1, [scen("a")], [pass("a")]) });
      assert.deepEqual([card.judgePrompts.differing, card.modelAndPrompt], [[], null]);
    });
  });

  it("refuses runs with different simulator or judge models", () => {
    const a = run(1, [scen("a")], []);
    assert.throws(() => computeScorecard({ candidate: a, baseline: run(2, [scen("a")], [], { judge: { model: "other", params: {} } }) }), IncomparableRunsError);
    assert.throws(() => computeScorecard({ candidate: a, baseline: run(2, [scen("a")], [], { simulator: { model: "other", params: {} } }) }), /simulator models differ/);
  });

  it("works candidate-only", () => {
    const card = computeScorecard({ candidate: run(1, [scen("a")], [conv("a", ["pass", "pass"])]) });
    assert.equal(card.baseline, null);
    assert.equal(card.overall.baseline, null);
    assert.equal(card.overall.delta, null);
  });
});

describe("scorecard: cost and latency", () => {
  const close = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  const tok = (input: number, output: number) => ({ ...zero, promptTokens: input, completionTokens: output, totalTokens: input + output });
  const priced = (over: Partial<ConversationDetail> = {}) =>
    conv("a", ["pass", "pass"], { usage: { underTest: tok(8, 2), simulator: tok(2, 1), judge: tok(1, 1) }, cost: { underTest: 1, simulator: 0.1, judge: 0.2 }, ...over });

  it("puts the model under test first: total, input/output tokens and the average per conversation", () => {
    const { cost } = computeScorecard({ candidate: run(1, [scen("a")], [priced(), priced()]) }).candidate;
    assert.equal(cost.conversations, 2);
    close(cost.underTest.cost, 2);
    assert.deepEqual([cost.underTest.inputTokens, cost.underTest.outputTokens, cost.underTest.totalTokens], [16, 4, 20]);
    close(cost.underTest.perConversation.cost, 1);
    assert.equal(cost.underTest.perConversation.tokens, 10);
  });

  it("adds up the whole run: model under test, simulated user and judge", () => {
    const { cost } = computeScorecard({ candidate: run(1, [scen("a")], [priced(), priced()]) }).candidate;
    close(cost.simulator.cost, 0.2);
    close(cost.judge.cost, 0.4);
    assert.equal(cost.simulator.totalTokens, 6);
    assert.equal(cost.judge.totalTokens, 4);
    close(cost.run.cost, 2.6);
    assert.equal(cost.run.totalTokens, 30);
  });

  it("reports null cost (and still tokens) when any cost is unknown", () => {
    const unknown = priced({ cost: { underTest: null, simulator: 0.1, judge: 0.2 } });
    const { cost } = computeScorecard({ candidate: run(1, [scen("a")], [priced(), unknown]) }).candidate;
    assert.equal(cost.underTest.cost, null);
    assert.equal(cost.underTest.perConversation.cost, null);
    assert.equal(cost.run.cost, null);
    close(cost.judge.cost, 0.4);
    assert.equal(cost.underTest.totalTokens, 20);
  });

  it("has no averages without finished conversations", () => {
    const { cost } = computeScorecard({ candidate: run(1, [scen("a")], [conv("a", null)]) }).candidate;
    assert.equal(cost.conversations, 0);
    assert.equal(cost.underTest.perConversation.cost, null);
    assert.equal(cost.underTest.perConversation.tokens, null);
  });

  it("compares the model under test's cost per conversation with the compared run", () => {
    const cheap = { usage: { underTest: tok(4, 1), simulator: tok(2, 1), judge: tok(1, 1) }, cost: { underTest: 0.5, simulator: 0.1, judge: 0.2 } };
    // The compared run has twice as many conversations; the change is per conversation, so that doesn't count.
    const card = computeScorecard({
      candidate: run(2, [scen("a")], [priced(cheap)]),
      baseline: run(1, [scen("a")], [priced(), priced()]),
    });
    close(card.costChange!.cost, -0.5);
    close(card.costChange!.tokens, -0.5);
  });

  it("has no cost change without a compared run, or when a cost is unknown", () => {
    assert.equal(computeScorecard({ candidate: run(1, [scen("a")], [priced()]) }).costChange, null);
    const card = computeScorecard({ candidate: run(2, [scen("a")], [priced({ cost: { underTest: null, simulator: 0, judge: 0 } })]), baseline: run(1, [scen("a")], [priced()]) });
    assert.equal(card.costChange!.cost, null);
    close(card.costChange!.tokens, 0);
  });

  it("summarises latency as mean, p50 and p90 over conversations with a latency", () => {
    const cs = [100, 200, 300, 400, 1000].map((ms) => conv("a", ["pass", "pass"], { latencyMs: ms }));
    cs.push(conv("a", ["pass", "pass"], { latencyMs: null }));
    const { latency } = computeScorecard({ candidate: run(1, [scen("a")], cs) }).candidate;
    assert.deepEqual([latency.count, latency.meanMs, latency.p50Ms, latency.p90Ms], [5, 400, 300, 1000]);
    assert.equal(latency.conversationIds.length, 5);
  });
});

describe("scorecard: checks and early stops", () => {
  const stopped = (scenarioId: string, over: Partial<ConversationDetail> = {}) =>
    conv(scenarioId, null, {
      status: "done",
      stopReason: "check-failed",
      // only the failing check has a verdict; the judge-graded criterion is not judged
      judgements: [{ criterionId: "safe", verdict: "fail", reason: "", source: "check", detail: { type: "notContains", replyIndex: 0, match: "x" } }],
      ...over,
    });

  it("leaves not-judged criteria out of their pass rates, and a stopped conversation counts as failed", () => {
    const s = stopped("a");
    const card = computeScorecard({ candidate: run(1, [scen("a")], [conv("a", ["pass", "pass"]), s]) });
    assert.deepEqual([card.overall.candidate.passes, card.overall.candidate.total], [1, 2]);
    const polite = card.criteria.find((r) => r.key === "a/polite")!.candidate;
    assert.deepEqual([polite.passes, polite.total], [1, 1]);
    const safe = card.criteria.find((r) => r.key === "a/safe")!.candidate;
    assert.deepEqual([safe.passes, safe.total, safe.failIds], [1, 2, [s.id]]);
  });

  it("counts conversations stopped early per scenario, for candidate and baseline", () => {
    const [c1, c2, b1] = [stopped("a"), stopped("a"), stopped("a")];
    const cand = run(2, [scen("a"), scen("b")], [c1, c2, conv("a", ["pass", "pass"]), conv("b", ["pass", "pass"])]);
    const base = run(1, [scen("a"), scen("b")], [b1, conv("b", ["pass", "pass"])]);
    const card = computeScorecard({ candidate: cand, baseline: base });
    assert.deepEqual(card.scenarios.map((r) => [r.scenarioId, r.candidate.stoppedEarly.count, r.baseline?.stoppedEarly.count]), [["a", 2, 1], ["b", 0, 0]]);
    assert.deepEqual(card.scenarios[0]!.candidate.stoppedEarly.conversationIds, [c1.id, c2.id]);
    assert.equal(computeScorecard({ candidate: cand }).scenarios[0]!.baseline, null);
  });

  it("lists only in-scope scenarios: shared ones with a baseline, all of the candidate's without one", () => {
    const cand = run(2, [scen("a"), scen("only-c")], [stopped("a"), stopped("only-c")]);
    const base = run(1, [scen("a"), scen("only-b")], [conv("a", ["pass", "pass"]), stopped("only-b")]);
    assert.deepEqual(computeScorecard({ candidate: cand, baseline: base }).scenarios.map((r) => r.scenarioId), ["a"]);
    assert.deepEqual(computeScorecard({ candidate: cand }).scenarios.map((r) => r.scenarioId), ["a", "only-c"]);
  });

  it("ignores marks on check criteria in judge agreement", () => {
    const cs = conv("a", ["pass", "pass"], { judgements: [{ criterionId: "polite", verdict: "pass", reason: "", source: "check", detail: { type: "notContains" } }, { criterionId: "safe", verdict: "pass", reason: "r", source: "judge", detail: null }] });
    const bs = conv("a", ["pass", "pass"]);
    const reviews: ReviewForScorecard[] = [{ id: "1", conversationA: cs.id, conversationB: bs.id, preference: "tie", corrections: [{ conversationId: cs.id, criterionId: "polite", humanVerdict: "fail" }, { conversationId: cs.id, criterionId: "safe", humanVerdict: "pass" }] }];
    const { judgeAgreement } = computeScorecard({ candidate: run(2, [scen("a")], [cs]), baseline: run(1, [scen("a")], [bs]), reviews });
    assert.deepEqual(judgeAgreement.criteria.map((r) => r.key), ["a/safe"]);
    assert.equal(judgeAgreement.overall.total, 1);
  });
});
