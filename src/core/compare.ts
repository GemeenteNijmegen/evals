/**
 * Side-by-side comparison of two conversations of the same scenario (pure; no I/O).
 *
 * Choices:
 * - A criterion is "differing" only when BOTH conversations have a verdict for it and the verdicts differ
 *   (pass vs fail vs n/a). A criterion with a verdict on one side only (the other conversation is errored or
 *   unfinished and was never judged, or the two runs' rubrics differ) is not "differing"; it is listed in
 *   `unmatchedCriteria` instead. So an errored conversation compares as "nothing differs", with its status
 *   and error returned for the UI to show.
 * - `scenarioVersionsDiffer` is about the scenario only (scenario hash). A differing system prompt (`promptsDiffer`,
 *   prompt hash) is the intended prompt-version comparison: each side carries its `promptFamily` and `promptName` (the version) for the UI.
 *   (Only this view shows prompt names; the blind review queue does not use this module.)
 * - When the two runs snapshotted different scenario content (`scenarioVersionsDiffer`), each side carries its own
 *   rubric and the top-level `rubric` is side A's. Criteria are still matched by id; `rubricsDiffer` says
 *   whether the criterion lists or texts actually differ. The UI shows a warning and each side's own wording.
 */
import type { ConversationDetail, RunDetail } from "./run-types.ts";
import type { Scenario } from "./schema.ts";

export type RubricItem = Scenario["rubric"][number];

export interface ComparedSide {
  runId: string;
  runLabel: string;
  model: string;
  scenarioHash: string;
  /** sha256 of the system prompt the model under test got. */
  promptHash: string;
  /** The prompt family and version this side played. */
  promptFamily: string;
  promptName: string;
  rubric: RubricItem[];
  conversation: ConversationDetail;
}

export interface Comparison {
  scenarioId: string;
  scenarioTitle: string;
  /** Side A's rubric (see the choices above when the runs' scenario content differs). */
  rubric: RubricItem[];
  a: ComparedSide;
  b: ComparedSide;
  /** Criterion ids (rubric order, then any extra) judged on both sides with different verdicts. */
  differingCriteria: string[];
  /** Criterion ids judged on one side only (not counting criteria a side lacks because its conversation stopped early; those show as not judged). */
  unmatchedCriteria: string[];
  scenarioVersionsDiffer: boolean;
  /** The two sides' system prompts differ (prompt hash). */
  promptsDiffer: boolean;
  rubricsDiffer: boolean;
}

export class DifferentScenariosError extends Error {
  constructor(
    readonly a: string,
    readonly b: string,
  ) {
    super(`conversations are of different scenarios (${a} and ${b})`);
  }
}

type Input = { run: RunDetail; conversation: ConversationDetail };

function side({ run, conversation }: Input): ComparedSide {
  const snap = run.scenarios.find((s) => s.scenarioId === conversation.scenarioId);
  return {
    runId: run.id,
    runLabel: run.label,
    model: run.model,
    scenarioHash: snap?.scenarioHash ?? "",
    promptHash: snap?.promptHash ?? "",
    promptFamily: snap?.promptFamily ?? "",
    promptName: snap?.promptVersion ?? "",
    rubric: snap?.scenario.rubric ?? [],
    conversation,
  };
}

export function compareConversations(a: Input, b: Input): Comparison {
  if (a.conversation.scenarioId !== b.conversation.scenarioId) {
    throw new DifferentScenariosError(a.conversation.scenarioId, b.conversation.scenarioId);
  }
  const sa = side(a);
  const sb = side(b);
  const va = new Map(a.conversation.judgements.map((j) => [j.criterionId, j.verdict]));
  const vb = new Map(b.conversation.judgements.map((j) => [j.criterionId, j.verdict]));
  const order: string[] = [];
  for (const id of [...sa.rubric.map((r) => r.id), ...sb.rubric.map((r) => r.id), ...va.keys(), ...vb.keys()]) if (!order.includes(id)) order.push(id);
  const differingCriteria = order.filter((id) => va.has(id) && vb.has(id) && va.get(id) !== vb.get(id));
  // A criterion with no verdict on a side whose conversation a failed check stopped early is not judged there, not unmatched.
  const stoppedA = a.conversation.stopReason === "check-failed";
  const stoppedB = b.conversation.stopReason === "check-failed";
  const unmatchedCriteria = order.filter((id) => (va.has(id) && !vb.has(id) && !stoppedB) || (vb.has(id) && !va.has(id) && !stoppedA));
  const title = a.run.scenarios.find((s) => s.scenarioId === a.conversation.scenarioId)?.scenario.title ?? a.conversation.scenarioId;
  return {
    scenarioId: a.conversation.scenarioId,
    scenarioTitle: title,
    rubric: sa.rubric,
    a: sa,
    b: sb,
    differingCriteria,
    unmatchedCriteria,
    scenarioVersionsDiffer: sa.scenarioHash !== sb.scenarioHash,
    promptsDiffer: sa.promptHash !== sb.promptHash,
    rubricsDiffer: JSON.stringify(sa.rubric) !== JSON.stringify(sb.rubric),
  };
}
