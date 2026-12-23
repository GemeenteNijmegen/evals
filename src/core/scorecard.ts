/**
 * The scorecard: a pure function from two runs (plain run detail data) to the comparison shown in the UI.
 * No I/O. Optional `reviews` add human preference share and per-criterion judge agreement (see below).
 *
 * Definitions (provisional, see docs/DESIGN.md):
 * - criterion pass rate = passes / (passes + fails); `n/a` verdicts are excluded;
 * - a conversation passes only if no criterion failed (a failed critical criterion is a failed criterion);
 * - overall pass rate = passing conversations / counted conversations;
 * - only `done` conversations are counted; `errored` ones are excluded from every rate and counted
 *   separately; `pending`/`running` ones are excluded and counted as `unfinished`.
 *
 * Choices:
 * - Criterion ids are only unique within a scenario, so criterion rows are per (scenario, criterion).
 * - With a baseline, scenarios present in only one run are listed and excluded from every comparison
 *   (rates, cost, latency of both runs use the shared scenarios only). Without one, all scenarios count.
 * - A regression is a row (overall, category or criterion) where both rates exist and candidate < baseline,
 *   ordered by size of the drop (ties: more conversations behind it first, then key).
 * - Critical failures are listed for the candidate over all its scenarios, regardless of baseline.
 * - Human preference: share of reviews (of this candidate/baseline pair) preferring candidate / baseline / tie.
 *   Reviews store conversation A = candidate conversation, B = baseline; reviews whose conversations are not
 *   A in the candidate run and B in the baseline run are ignored. Without a baseline there is no preference.
 * - Judge agreement per (scenario, criterion): over the reviewer's explicit marks (one correction row per
 *   criterion the reviewer marked agree or disagree; agree rows carry the judge's verdict), agreement =
 *   marks whose human verdict equals the judge's verdict / marks made. Criteria the reviewer did not mark
 *   are not counted. A mark on a criterion the judge did not judge, or that a check graded, is ignored.
 * - Not judged (a conversation stopped early by a failed check): the judge-graded criteria have no verdict, so
 *   they are left out of their pass rates like `n/a`; the conversation itself fails through the failed check.
 *   Each scenario counts its conversations stopped early, per run.
 * - Cost sums conversations that are `done`; a sum is null as soon as one conversation lacks that cost.
 * - The cost change compares the model under test's average per finished conversation, so runs with a
 *   different number of samples still compare fairly.
 */
import type { ConversationDetail, PromptState, PromptVersionRef, RunDetail } from "./run-types.ts";

/** The slice of a run detail the scorecard reads. */
export type ScorecardRun = Pick<RunDetail, "id" | "label" | "model" | "modelParams" | "prompt" | "simulator" | "judge" | "scenarios" | "conversations">;

export interface ScorecardInput {
  candidate: ScorecardRun;
  /** Omit for a candidate-only scorecard. */
  baseline?: ScorecardRun | null;
  /** Submitted reviews of this candidate/baseline pair; omit for none. */
  reviews?: ReviewForScorecard[];
}

/** A stored review: A = candidate conversation, B = baseline conversation; preference "A" means candidate. */
export interface ReviewForScorecard {
  id: string;
  conversationA: string;
  conversationB: string;
  preference: "A" | "B" | "tie";
  corrections: { conversationId: string; criterionId: string; humanVerdict: "pass" | "fail" | "n/a" }[];
}

/** A review behind a number: link to the pair via the side-by-side view. */
export interface ReviewRef {
  reviewId: string;
  candidateConversationId: string;
  baselineConversationId: string;
}

export interface PreferenceShare {
  count: number;
  /** Fraction of all reviews (0..1); null when there are none. */
  share: number | null;
  reviews: ReviewRef[];
}

export interface AgreementRow {
  /** `scenarioId/criterionId` */
  key: string;
  scenarioId: string;
  criterionId: string;
  label: string;
  agree: number;
  disagree: number;
  /** agree + disagree */
  total: number;
  rate: number | null;
  /** Reviews with an agreeing / disagreeing mark on this criterion. */
  agreeReviews: ReviewRef[];
  disagreeReviews: ReviewRef[];
}

/** `differences`: for each model role that differs, "<candidate model> vs <baseline model>" (model names are never translated). */
export class IncomparableRunsError extends Error {
  constructor(
    message: string,
    readonly differences: { simulator?: string; judge?: string } = {},
  ) {
    super(message);
  }
}

/** Pass counts with the conversations behind them. `rate` is a fraction (0..1), null when total is 0. */
export interface Rate {
  passes: number;
  /** passes + fails */
  total: number;
  rate: number | null;
  passIds: string[];
  failIds: string[];
}

export interface RateRow {
  /** Category id, or `scenarioId/criterionId` for criterion rows. */
  key: string;
  label: string;
  scenarioId?: string;
  category?: string;
  critical?: boolean;
  candidate: Rate;
  baseline: Rate | null;
  /** candidate.rate - baseline.rate (fraction); null when either is unknown. */
  delta: number | null;
  regression: boolean;
}

/** Per-scenario figures that are no rate: how many conversations a failed check cut short (`check-failed`). */
export interface ScenarioRow {
  scenarioId: string;
  title: string;
  candidate: { stoppedEarly: Excluded };
  baseline: { stoppedEarly: Excluded } | null;
}

export interface CriticalFailure {
  scenarioId: string;
  criterionId: string;
  criterion: string;
  conversationIds: string[];
}

export interface Excluded {
  count: number;
  conversationIds: string[];
}

/** Cost and tokens of one role (or the whole run) over the finished conversations. */
export interface RoleCost {
  /** USD; null when unknown for at least one conversation. */
  cost: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface CostSummary {
  /** Finished (`done`) conversations the sums are over. */
  conversations: number;
  /** The model or prompt under test: what the comparison is about. */
  underTest: RoleCost & { perConversation: { cost: number | null; tokens: number | null } };
  simulator: RoleCost;
  judge: RoleCost;
  /** Everything the run spent: model under test, simulated user and judge. */
  run: RoleCost;
  conversationIds: string[];
}

/** Relative change of the model under test's average per conversation (-0.2 = 20% cheaper); null when unknown. */
export interface CostChange {
  cost: number | null;
  tokens: number | null;
}

export interface LatencySummary {
  count: number;
  meanMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  conversationIds: string[];
}

export interface RunSide {
  runId: string;
  label: string;
  /** The prompt version the run tested; null for a model run. */
  prompt: PromptVersionRef | null;
  /** Filled in by the API (needs the version files): the tested version's state; null for a model run. */
  promptState?: PromptState | null;
  /** Filled in by the API: display name of the user who started the run. */
  startedBy?: string | null;
  errored: Excluded;
  unfinished: Excluded;
  cost: CostSummary;
  latency: LatencySummary;
}

export interface Scorecard {
  candidate: RunSide;
  baseline: RunSide | null;
  /** Candidate vs compared run; null without a compared run. */
  costChange: CostChange | null;
  overall: RateRow;
  /** Regressions first (largest drop first), then the rest in scenario order. */
  categories: RateRow[];
  criteria: RateRow[];
  /** Per scenario (candidate order first): conversations a failed check stopped early, per run. */
  scenarios: ScenarioRow[];
  /** Failed critical criteria of the candidate (all its scenarios), with the failing conversation ids. */
  criticalFailures: CriticalFailure[];
  /** Warning 1: scenario versions (scenario hash only; a prompt-only difference is not listed). */
  scenarioVersions: {
    differing: { scenarioId: string; candidateHash: string; baselineHash: string }[];
    candidateOnly: string[];
    baselineOnly: string[];
  };
  /** Warning 2: shared scenarios whose judge reference prompt differs between the runs. */
  judgePrompts: { differing: { scenarioId: string }[] };
  /** Warning 3: the model (alias or params) and the system prompt both differ; null when not. */
  modelAndPrompt: { candidateModel: string; baselineModel: string; promptScenarioIds: string[] } | null;
  /** Human preference over the reviews of this pair (all zero without reviews or without a baseline). */
  preference: { total: number; candidate: PreferenceShare; baseline: PreferenceShare; tie: PreferenceShare };
  /** Judge agreement per criterion that has at least one mark, plus the overall figure. */
  judgeAgreement: { overall: { agree: number; disagree: number; total: number; rate: number | null }; criteria: AgreementRow[] };
}

/** Null when the runs may be compared, otherwise the reason they may not. */
export function incomparableReason(candidate: ScorecardRun, baseline: ScorecardRun): string | null {
  return incomparable(candidate, baseline)?.message ?? null;
}

function incomparable(candidate: ScorecardRun, baseline: ScorecardRun): IncomparableRunsError | null {
  const differences: { simulator?: string; judge?: string } = {};
  const diffs: string[] = [];
  if (candidate.simulator.model !== baseline.simulator.model) {
    differences.simulator = `${candidate.simulator.model} vs ${baseline.simulator.model}`;
    diffs.push(`simulator models differ (${differences.simulator})`);
  }
  if (candidate.judge.model !== baseline.judge.model) {
    differences.judge = `${candidate.judge.model} vs ${baseline.judge.model}`;
    diffs.push(`judge models differ (${differences.judge})`);
  }
  return diffs.length ? new IncomparableRunsError(`Runs cannot be compared: ${diffs.join("; ")}.`, differences) : null;
}

export function computeScorecard(input: ScorecardInput): Scorecard {
  const { candidate } = input;
  const baseline = input.baseline ?? null;
  if (baseline) {
    const err = incomparable(candidate, baseline);
    if (err) throw err;
  }

  const cSnap = new Map(candidate.scenarios.map((s) => [s.scenarioId, s]));
  const bSnap = new Map((baseline?.scenarios ?? []).map((s) => [s.scenarioId, s]));
  const shared = baseline ? new Set([...cSnap.keys()].filter((id) => bSnap.has(id))) : null;
  const inScope = (scenarioId: string) => shared === null || shared.has(scenarioId);
  const sharedPairs = [...cSnap].filter(([id]) => bSnap.has(id)).map(([id, cs]) => ({ id, cs, bs: bSnap.get(id)! }));

  const scenarioVersions = {
    differing: sharedPairs
      .filter(({ cs, bs }) => cs.scenarioHash !== bs.scenarioHash)
      .map(({ id, cs, bs }) => ({ scenarioId: id, candidateHash: cs.scenarioHash, baselineHash: bs.scenarioHash })),
    candidateOnly: baseline ? [...cSnap.keys()].filter((id) => !bSnap.has(id)) : [],
    baselineOnly: baseline ? [...bSnap.keys()].filter((id) => !cSnap.has(id)) : [],
  };
  const judgePrompts = { differing: sharedPairs.filter(({ cs, bs }) => cs.judgeSystemPrompt !== bs.judgeSystemPrompt).map(({ id }) => ({ scenarioId: id })) };
  const promptScenarioIds = sharedPairs.filter(({ cs, bs }) => cs.promptHash !== bs.promptHash).map(({ id }) => id);
  const modelDiffers = baseline !== null && (candidate.model !== baseline.model || stable(candidate.modelParams) !== stable(baseline.modelParams));
  const modelAndPrompt = modelDiffers && promptScenarioIds.length ? { candidateModel: candidate.model, baselineModel: baseline!.model, promptScenarioIds } : null;

  const c = analyse(candidate, inScope);
  const b = baseline ? analyse(baseline, inScope) : null;

  const row = (key: string, label: string, extra: Partial<RateRow>, cr: Rate, br: Rate | null): RateRow => {
    const delta = br && cr.rate !== null && br.rate !== null ? cr.rate - br.rate : null;
    return { key, label, ...extra, candidate: cr, baseline: br, delta, regression: delta !== null && delta < 0 };
  };

  // Categories: union of both sides' categories, candidate order first.
  const categoryKeys = unique([...c.categories(), ...(b?.categories() ?? [])]);
  const categories = categoryKeys.map((k) => row(k, k, { category: k }, c.rate((x) => x.category === k), b ? b.rate((x) => x.category === k) : null));

  // Criteria: union of both sides' rubrics (per scenario), candidate order first.
  const criterionKeys = new Map<string, { scenarioId: string; criterionId: string; criterion: string; critical: boolean; category: string }>();
  for (const side of [c, b]) {
    for (const s of side?.runScenarios ?? []) {
      for (const r of s.scenario.rubric) {
        const key = `${s.scenarioId}/${r.id}`;
        if (!criterionKeys.has(key)) {
          criterionKeys.set(key, { scenarioId: s.scenarioId, criterionId: r.id, criterion: r.criterion, critical: r.critical, category: s.scenario.category });
        }
      }
    }
  }
  const criteria = [...criterionKeys].map(([key, k]) =>
    row(
      key,
      k.criterion,
      { scenarioId: k.scenarioId, category: k.category, critical: k.critical },
      c.criterionRate(k.scenarioId, k.criterionId),
      b ? b.criterionRate(k.scenarioId, k.criterionId) : null,
    ),
  );

  const scenarioTitles = new Map<string, string>();
  for (const side of [c, b]) for (const s of side?.runScenarios ?? []) if (!scenarioTitles.has(s.scenarioId)) scenarioTitles.set(s.scenarioId, s.scenario.title);
  const scenarios: ScenarioRow[] = [...scenarioTitles]
    .filter(([scenarioId]) => inScope(scenarioId))
    .map(([scenarioId, title]) => ({
    scenarioId,
    title,
    candidate: { stoppedEarly: c.stoppedEarly(scenarioId) },
    baseline: b ? { stoppedEarly: b.stoppedEarly(scenarioId) } : null,
  }));

  const overall = row("overall", "Overall", {}, c.rate(() => true), b ? b.rate(() => true) : null);

  // Critical failures: the candidate's whole run, not just the shared scenarios.
  const all = analyse(candidate, () => true);
  const criticalFailures: CriticalFailure[] = [];
  for (const s of all.runScenarios) {
    for (const r of s.scenario.rubric) {
      if (!r.critical) continue;
      const ids = all.convs.filter((x) => x.scenarioId === s.scenarioId && x.verdicts.get(r.id) === "fail").map((x) => x.id);
      if (ids.length) criticalFailures.push({ scenarioId: s.scenarioId, criterionId: r.id, criterion: r.criterion, conversationIds: ids });
    }
  }

  const candidateSide = side(candidate, c);
  const baselineSide = baseline && b ? side(baseline, b) : null;
  return {
    candidate: candidateSide,
    baseline: baselineSide,
    costChange: baselineSide ? costChange(candidateSide, baselineSide) : null,
    overall,
    categories: regressionsFirst(categories),
    criteria: regressionsFirst(criteria),
    scenarios,
    criticalFailures,
    scenarioVersions,
    judgePrompts,
    modelAndPrompt,
    ...humanReview(candidate, baseline, input.reviews ?? []),
  };
}

function humanReview(candidate: ScorecardRun, baseline: ScorecardRun | null, all: ReviewForScorecard[]): Pick<Scorecard, "preference" | "judgeAgreement"> {
  const cConv = new Map(candidate.conversations.map((x) => [x.id, x]));
  const bConv = new Map((baseline?.conversations ?? []).map((x) => [x.id, x]));
  const reviews = baseline ? all.filter((r) => cConv.has(r.conversationA) && bConv.has(r.conversationB)) : [];
  const ref = (r: ReviewForScorecard): ReviewRef => ({ reviewId: r.id, candidateConversationId: r.conversationA, baselineConversationId: r.conversationB });
  const share = (pick: (r: ReviewForScorecard) => boolean): PreferenceShare => {
    const sel = reviews.filter(pick);
    return { count: sel.length, share: reviews.length ? sel.length / reviews.length : null, reviews: sel.map(ref) };
  };
  const preference = { total: reviews.length, candidate: share((r) => r.preference === "A"), baseline: share((r) => r.preference === "B"), tie: share((r) => r.preference === "tie") };

  const labels = new Map<string, string>();
  for (const run of [candidate, baseline]) for (const s of run?.scenarios ?? []) for (const r of s.scenario.rubric) if (!labels.has(`${s.scenarioId}/${r.id}`)) labels.set(`${s.scenarioId}/${r.id}`, r.criterion);
  const rows = new Map<string, AgreementRow>();
  for (const r of reviews) {
    for (const c of r.corrections) {
      const conv = cConv.get(c.conversationId) ?? bConv.get(c.conversationId);
      const judged = conv?.judgements.find((j) => j.criterionId === c.criterionId);
      if (!conv || !judged || judged.source === "check") continue; // check verdicts are not the judge's
      const key = `${conv.scenarioId}/${c.criterionId}`;
      const row = rows.get(key) ?? { key, scenarioId: conv.scenarioId, criterionId: c.criterionId, label: labels.get(key) ?? c.criterionId, agree: 0, disagree: 0, total: 0, rate: null, agreeReviews: [], disagreeReviews: [] };
      const agrees = judged.verdict === c.humanVerdict;
      row[agrees ? "agree" : "disagree"]++;
      (agrees ? row.agreeReviews : row.disagreeReviews).push(ref(r));
      rows.set(key, row);
    }
  }
  const criteria = [...rows.values()].map((r) => ({ ...r, total: r.agree + r.disagree, rate: r.agree / (r.agree + r.disagree) }));
  const agree = criteria.reduce((n, r) => n + r.agree, 0);
  const total = criteria.reduce((n, r) => n + r.total, 0);
  return { preference, judgeAgreement: { overall: { agree, disagree: total - agree, total, rate: total ? agree / total : null }, criteria } };
}

// ---------------------------------------------------------------------------------------------

interface Counted {
  id: string;
  scenarioId: string;
  category: string;
  passed: boolean;
  verdicts: Map<string, "pass" | "fail" | "n/a">;
}

function analyse(run: ScorecardRun, inScope: (scenarioId: string) => boolean) {
  const runScenarios = run.scenarios.filter((s) => inScope(s.scenarioId));
  const category = new Map(runScenarios.map((s) => [s.scenarioId, s.scenario.category]));
  const scoped = run.conversations.filter((x) => category.has(x.scenarioId));
  const convs: Counted[] = scoped
    .filter((x) => x.status === "done")
    .map((x) => ({
      id: x.id,
      scenarioId: x.scenarioId,
      category: category.get(x.scenarioId)!,
      passed: !x.judgements.some((j) => j.verdict === "fail"),
      verdicts: new Map(x.judgements.map((j) => [j.criterionId, j.verdict])),
    }));
  const toRate = (passIds: string[], failIds: string[]): Rate => {
    const total = passIds.length + failIds.length;
    return { passes: passIds.length, total, rate: total ? passIds.length / total : null, passIds, failIds };
  };
  return {
    runScenarios,
    convs,
    scoped,
    stoppedEarly: (scenarioId: string): Excluded => {
      const ids = scoped.filter((x) => x.scenarioId === scenarioId && x.status === "done" && x.stopReason === "check-failed").map((x) => x.id);
      return { count: ids.length, conversationIds: ids };
    },
    categories: () => unique(runScenarios.map((s) => s.scenario.category)),
    rate: (pick: (x: Counted) => boolean) => {
      const sel = convs.filter(pick);
      return toRate(sel.filter((x) => x.passed).map((x) => x.id), sel.filter((x) => !x.passed).map((x) => x.id));
    },
    criterionRate: (scenarioId: string, criterionId: string) => {
      const sel = convs.filter((x) => x.scenarioId === scenarioId);
      return toRate(
        sel.filter((x) => x.verdicts.get(criterionId) === "pass").map((x) => x.id),
        sel.filter((x) => x.verdicts.get(criterionId) === "fail").map((x) => x.id),
      );
    },
  };
}

function side(run: ScorecardRun, a: ReturnType<typeof analyse>): RunSide {
  const ids = (cs: ConversationDetail[]) => ({ count: cs.length, conversationIds: cs.map((x) => x.id) });
  const done = a.scoped.filter((x) => x.status === "done");
  const sum = (pick: (x: ConversationDetail) => number | null) => {
    let total = 0;
    for (const x of done) {
      const v = pick(x);
      if (v === null) return null;
      total += v;
    }
    return total;
  };
  const roleCost = (role: Role): RoleCost => {
    const tokens = (pick: (u: { promptTokens: number; completionTokens: number; totalTokens: number }) => number) =>
      done.reduce((n, x) => n + (x.usage ? pick(x.usage[role]) : 0), 0);
    return { cost: sum((x) => x.cost[role]), inputTokens: tokens((u) => u.promptTokens), outputTokens: tokens((u) => u.completionTokens), totalTokens: tokens((u) => u.totalTokens) };
  };
  const lat = done.filter((x) => x.latencyMs !== null);
  const sorted = lat.map((x) => x.latencyMs!).sort((p, q) => p - q);
  const pct = (p: number) => (sorted.length ? sorted[Math.ceil(p * sorted.length) - 1]! : null);
  const underTest = roleCost("underTest");
  const simulator = roleCost("simulator");
  const judge = roleCost("judge");
  const avg = (v: number | null) => (v === null || !done.length ? null : v / done.length);
  return {
    runId: run.id,
    label: run.label,
    prompt: run.prompt,
    errored: ids(a.scoped.filter((x) => x.status === "errored")),
    unfinished: ids(a.scoped.filter((x) => x.status === "pending")),
    cost: {
      conversations: done.length,
      underTest: { ...underTest, perConversation: { cost: avg(underTest.cost), tokens: avg(underTest.totalTokens) } },
      simulator,
      judge,
      run: totalOf([underTest, simulator, judge]),
      conversationIds: done.map((x) => x.id),
    },
    latency: {
      count: sorted.length,
      meanMs: sorted.length ? sorted.reduce((p, q) => p + q, 0) / sorted.length : null,
      p50Ms: pct(0.5),
      p90Ms: pct(0.9),
      conversationIds: lat.map((x) => x.id),
    },
  };
}

type Role = "underTest" | "simulator" | "judge";

function totalOf(parts: RoleCost[]): RoleCost {
  const add = (pick: (r: RoleCost) => number) => parts.reduce((n, r) => n + pick(r), 0);
  return {
    cost: parts.some((r) => r.cost === null) ? null : add((r) => r.cost!),
    inputTokens: add((r) => r.inputTokens),
    outputTokens: add((r) => r.outputTokens),
    totalTokens: add((r) => r.totalTokens),
  };
}

function costChange(candidate: RunSide, baseline: RunSide): CostChange {
  const rel = (c: number | null, b: number | null) => (c === null || b === null || b === 0 ? null : (c - b) / b);
  const c = candidate.cost.underTest.perConversation;
  const b = baseline.cost.underTest.perConversation;
  return { cost: rel(c.cost, b.cost), tokens: rel(c.tokens, b.tokens) };
}

function regressionsFirst(rows: RateRow[]): RateRow[] {
  const total = (r: RateRow) => r.candidate.total + (r.baseline?.total ?? 0);
  const regs = rows
    .filter((r) => r.regression)
    .sort((p, q) => p.delta! - q.delta! || total(q) - total(p) || p.key.localeCompare(q.key));
  return [...regs, ...rows.filter((r) => !r.regression)];
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/** JSON with sorted object keys, so equal params compare equal whatever their key order. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => p.localeCompare(q))) : x));
}
