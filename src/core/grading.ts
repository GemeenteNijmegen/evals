import { isPerReplyCheck, runCheck, type CheckDetail, type VerdictSource } from "./checks.ts";
import type { GatewayClient } from "./gateway.ts";
import { judgeConversation, type Judgement } from "./judge.ts";
import type { ModelSpec, PlayedConversation, RoleTotals, Turn } from "./player.ts";
import type { Scenario } from "./schema.ts";

/** A verdict on one criterion, from the judge or from a check. A check verdict has an empty `reason` and a `detail`. */
export interface GradedVerdict extends Judgement {
  source: VerdictSource;
  /** Structured explanation of a check verdict (null for judge verdicts). */
  detail: CheckDetail | null;
}

/** For `playConversation`: true once any stop-on-fail check of the rubric fails over the turns so far. */
export function stopOnFailPredicate(scenario: Scenario): (turns: readonly Turn[]) => boolean {
  const stoppers = scenario.rubric.filter((c) => c.check && c.stopOnFail && isPerReplyCheck(c.check));
  return (turns) => stoppers.some((c) => !runCheck(c.check!, turns).pass);
}

/**
 * Grades a played conversation against the scenario's rubric: criteria with a check get their verdict from the
 * checks module, the others from the judge (one call, not made when no criterion needs it). Returns one verdict
 * per criterion, in rubric order.
 */
export async function gradeConversation(input: {
  gateway: GatewayClient;
  judge: ModelSpec;
  scenario: Scenario;
  systemPrompt: string;
  turns: Turn[];
  totals: RoleTotals;
  /** When "check-failed", the judge is not called and judge-graded criteria and `contains` checks that have not passed get no verdict (not judged). */
  stopReason?: PlayedConversation["stopReason"];
}): Promise<GradedVerdict[]> {
  const { scenario, turns } = input;
  const notJudged = input.stopReason === "check-failed";
  const judged = scenario.rubric.filter((c) => !c.check);
  const judgements = judged.length && !notJudged ? await judgeConversation({ ...input, scenario: { ...scenario, rubric: judged } }) : [];
  const byId = new Map(judgements.map((j) => [j.criterionId, j]));
  return scenario.rubric.flatMap((c): GradedVerdict[] => {
    if (c.check) {
      const r = runCheck(c.check, turns);
      // A whole-conversation check that has not passed over a conversation cut short could still have passed: not judged.
      if (notJudged && !isPerReplyCheck(c.check) && !r.pass) return [];
      return [{ criterionId: c.id, verdict: r.pass ? "pass" : "fail", reason: "", source: "check", detail: r.detail }];
    }
    return notJudged ? [] : [{ ...byId.get(c.id)!, source: "judge", detail: null }];
  });
}
