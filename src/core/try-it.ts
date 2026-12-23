import type { GatewayClient } from "./gateway.ts";
import { gradeConversation, stopOnFailPredicate, type GradedVerdict } from "./grading.ts";
import { emptyPerRole, playConversation, type ModelSpec, type PerRole, type PlayedConversation } from "./player.ts";
import type { Scenario } from "./schema.ts";

export interface TryItResult {
  turns: PlayedConversation["turns"];
  stopReason: PlayedConversation["stopReason"];
  reportedModel: string | null;
  verdicts: GradedVerdict[];
  /** Usage and cost per role (underTest / simulator / judge). */
  totals: PerRole;
}

/** Plays and judges one conversation. Nothing is stored. */
export async function tryIt(input: {
  gateway: GatewayClient;
  scenario: Scenario;
  /** What the model under test receives. */
  systemPrompt: string;
  /** What the judge sees as the assistant's prompt; defaults to systemPrompt (differs when trying a non-current version). */
  judgeSystemPrompt?: string;
  underTest: ModelSpec;
  simulator: ModelSpec;
  judge: ModelSpec;
}): Promise<TryItResult> {
  const totals = emptyPerRole();
  const played = await playConversation({ ...input, totals, shouldStop: stopOnFailPredicate(input.scenario) });
  const verdicts = await gradeConversation({ ...input, systemPrompt: input.judgeSystemPrompt ?? input.systemPrompt, turns: played.turns, stopReason: played.stopReason, totals: totals.judge });
  return { turns: played.turns, stopReason: played.stopReason, reportedModel: played.reportedModel, verdicts, totals };
}
