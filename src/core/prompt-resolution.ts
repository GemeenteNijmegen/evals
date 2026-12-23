import type { PromptStore } from "./store.ts";

/**
 * The prompts of one conversation. The model under test plays `versionId` when given, else the family's current
 * version; the judge always grades against the current version. `version` is the one the model plays.
 * A family that does not exist resolves to empty prompts and an empty version.
 */
export async function resolveSystemPrompts(
  prompts: PromptStore,
  familyId: string,
  versionId?: string,
): Promise<{ family: string; version: string; judgeVersion: string; systemPrompt: string; judgeSystemPrompt: string }> {
  const current = await prompts.getCurrent(familyId);
  const judgeSystemPrompt = current?.content ?? "";
  if (versionId === undefined || versionId === current?.id) {
    return { family: familyId, version: current?.id ?? "", judgeVersion: current?.id ?? "", systemPrompt: judgeSystemPrompt, judgeSystemPrompt };
  }
  const played = await prompts.getVersion(familyId, versionId);
  return { family: familyId, version: versionId, judgeVersion: current?.id ?? "", systemPrompt: played?.content ?? judgeSystemPrompt, judgeSystemPrompt };
}
