/**
 * Review queue: pure ordering of candidate/baseline conversation pairs for blind A/B review (no I/O).
 *
 * Pairing: a candidate conversation and the baseline conversation of the same scenario with the same sample
 * index. Only pairs where BOTH are `done` are offered; pairs already reviewed are skipped.
 *
 * Priority (stable; ties keep the candidate run's scenario order, then sample index):
 *  1. "regression": the candidate conversation FAILS a criterion that the baseline conversation PASSES
 *     (conversation level, matched by criterion id). Pairs with more regressed criteria come first.
 *  2. "uncertain": in either run, some criterion of this pair's scenario has differing verdicts across that
 *     scenario's `done` samples (pass/fail/n/a: any two different verdicts) - the judge is inconsistent there.
 *     Only judge-graded criteria count: differing check verdicts are model variance, not judge uncertainty.
 *  3. "other": everything else.
 *
 * Storage convention (review documents): conversation A is always the CANDIDATE conversation and B the BASELINE
 * conversation; `leftSide` says which of the two was shown on the left. Preference "A" = candidate.
 *
 * Side randomisation: `chooseLeft(candidateConversationId, baselineConversationId)` must be a pure function of
 * its arguments. The default hashes the two keys, so the same pair always has the same side on the left
 * (refetching never reshuffles, and submit can recompute it instead of trusting the client).
 */
import { createHash } from "node:crypto";
import type { ConversationDetail, RunDetail } from "./run-types.ts";

export type QueueRun = Pick<RunDetail, "scenarios" | "conversations">;
export type Side = "A" | "B";
export type Priority = "regression" | "uncertain" | "other";
export type ChooseLeft = (candidateConversationId: string, baselineConversationId: string) => Side;

export interface QueuePair {
  scenarioId: string;
  sampleIndex: number;
  candidate: ConversationDetail;
  baseline: ConversationDetail;
  priority: Priority;
  /** Criterion ids the candidate fails and the baseline passes. */
  regressedCriteria: string[];
  /** Which conversation is shown on the left: "A" = candidate, "B" = baseline. */
  leftSide: Side;
}

export const defaultChooseLeft: ChooseLeft = (a, b) => (createHash("sha256").update(`${a}:${b}`).digest()[0]! & 1 ? "A" : "B");

export const pairKey = (candidateConversationId: string, baselineConversationId: string) => `${candidateConversationId}:${baselineConversationId}`;

const RANK: Record<Priority, number> = { regression: 0, uncertain: 1, other: 2 };

export interface BuildQueueInput {
  candidate: QueueRun;
  baseline: QueueRun;
  /** Reviewed pairs as [candidate conversation key, baseline conversation key]. */
  reviewed?: Iterable<readonly [string, string]>;
  chooseLeft?: ChooseLeft;
}

/** Unreviewed, fully-judged pairs in review order. */
export function buildQueue(input: BuildQueueInput): QueuePair[] {
  const chooseLeft = input.chooseLeft ?? defaultChooseLeft;
  const reviewed = new Set([...(input.reviewed ?? [])].map(([a, b]) => pairKey(a, b)));
  const baseScenarios = new Set(input.baseline.scenarios.map((s) => s.scenarioId));
  const pairs: (QueuePair & { order: number })[] = [];

  input.candidate.scenarios.forEach((s, order) => {
    if (!baseScenarios.has(s.scenarioId)) return;
    const cands = input.candidate.conversations.filter((c) => c.scenarioId === s.scenarioId && c.status === "done");
    const bases = input.baseline.conversations.filter((c) => c.scenarioId === s.scenarioId && c.status === "done");
    const uncertain = hasDifferingVerdicts(cands) || hasDifferingVerdicts(bases);
    for (const c of cands) {
      const b = bases.find((x) => x.sampleIndex === c.sampleIndex);
      if (!b || reviewed.has(pairKey(c.id, b.id))) continue;
      const base = new Map(b.judgements.map((j) => [j.criterionId, j.verdict]));
      const regressedCriteria = c.judgements.filter((j) => j.verdict === "fail" && base.get(j.criterionId) === "pass").map((j) => j.criterionId);
      const priority: Priority = regressedCriteria.length ? "regression" : uncertain ? "uncertain" : "other";
      pairs.push({ scenarioId: s.scenarioId, sampleIndex: c.sampleIndex, candidate: c, baseline: b, priority, regressedCriteria, leftSide: chooseLeft(c.id, b.id), order });
    }
  });

  pairs.sort((p, q) => RANK[p.priority] - RANK[q.priority] || q.regressedCriteria.length - p.regressedCriteria.length || p.order - q.order || p.sampleIndex - q.sampleIndex);
  return pairs.map(({ order: _order, ...pair }) => pair);
}

function hasDifferingVerdicts(convs: ConversationDetail[]): boolean {
  const seen = new Map<string, Set<string>>();
  for (const c of convs) for (const j of c.judgements.filter((j) => j.source === "judge")) seen.set(j.criterionId, (seen.get(j.criterionId) ?? new Set()).add(j.verdict));
  return [...seen.values()].some((v) => v.size > 1);
}
