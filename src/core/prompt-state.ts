import type { UserService } from "./users.ts";
import { sha256 } from "./hash.ts";
import { versionId, type PromptState, type PromptUse, type RunDetail, type RunDetailView, type RunSummary, type RunSummaryView } from "./run-types.ts";
import type { PromptStore } from "./store.ts";

/** `currentHash` is the hash of the version file now, null when there is no such version any more. */
export const promptState = (snapshotHash: string, currentHash: string | null): PromptState =>
  currentHash === null ? "missing" : currentHash === snapshotHash ? "unchanged" : "edited";

const SEVERITY: Record<PromptState, number> = { unchanged: 0, edited: 1, missing: 2 };

/** One entry per family/version in first-seen order; when the states differ the worst one wins. */
export function worstStatePerVersion(uses: PromptUse[]): PromptUse[] {
  const out = new Map<string, PromptUse>();
  for (const u of uses) {
    const key = versionId(u);
    const seen = out.get(key);
    if (!seen || SEVERITY[u.state] > SEVERITY[seen.state]) out.set(key, u);
  }
  return [...out.values()];
}

/** Looks up the current hash of version files, reading each file once per reader. */
export function promptStateReader(prompts: PromptStore) {
  const cache = new Map<string, Promise<string | null>>();
  const currentHash = (family: string, version: string) => {
    const key = versionId({ family, version });
    let hit = cache.get(key);
    if (!hit) {
      hit = prompts.getVersion(family, version).then((v) => (v ? sha256(v.content) : null), () => null);
      cache.set(key, hit);
    }
    return hit;
  };
  return {
    state: async (family: string, version: string, snapshotHash: string) => promptState(snapshotHash, await currentHash(family, version)),
  };
}
export type PromptStateReader = ReturnType<typeof promptStateReader>;

export async function summaryState(reader: PromptStateReader, run: Pick<RunSummary, "prompt" | "promptHash">) {
  return run.prompt && run.promptHash !== null ? reader.state(run.prompt.family, run.prompt.version, run.promptHash) : null;
}

export async function summariesWithState(prompts: PromptStore, users: Pick<UserService, "nameOf">, runs: RunSummary[]): Promise<RunSummaryView[]> {
  const reader = promptStateReader(prompts);
  return Promise.all(runs.map(async (r) => ({ ...r, startedBy: await users.nameOf(r.createdBy), promptState: await summaryState(reader, r) })));
}

export async function runWithState(prompts: PromptStore, users: Pick<UserService, "nameOf">, run: RunDetail): Promise<RunDetailView> {
  const reader = promptStateReader(prompts);
  const scenarios = await Promise.all(
    run.scenarios.map(async (s) => ({
      ...s,
      promptState: await reader.state(s.promptFamily, s.promptVersion, s.promptHash),
      judgePromptState: await reader.state(s.promptFamily, s.judgePromptVersion, sha256(s.judgeSystemPrompt)),
    })),
  );
  type ScenarioWithState = (typeof scenarios)[number];
  const uses = (version: (s: ScenarioWithState) => string, state: (s: ScenarioWithState) => PromptState) =>
    worstStatePerVersion(scenarios.filter((s) => s.promptFamily && version(s)).map((s) => ({ family: s.promptFamily, version: version(s), state: state(s) })));
  return {
    ...run,
    startedBy: await users.nameOf(run.createdBy),
    scenarios,
    promptState: await summaryState(reader, run),
    promptsPlayed: uses((s) => s.promptVersion, (s) => s.promptState),
    judgedAgainst: uses((s) => s.judgePromptVersion, (s) => s.judgePromptState),
  };
}
