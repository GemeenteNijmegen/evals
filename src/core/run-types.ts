/** Wire types for runs, shared by the server and the UI (type-only imports in the UI; no runtime code here). */
import type { CheckDetail, VerdictSource } from "./checks.ts";
import type { Usage } from "./gateway.ts";
import type { Scenario } from "./schema.ts";

/** Derived from which files exist: `cancelled` when `cancelled.json` exists, else `done` once every expected conversation has a final file, else `running`. */
export type RunStatus = "running" | "done" | "cancelled";
/** `pending` is a conversation with no file yet or one Retry failed is replaying (`retrying` in the store); `done` and `errored` are final. */
export type ConversationStatus = "pending" | "done" | "errored";

/** Counts of conversations by status. A run is finished when pending and running are both 0. */
export interface RunProgress {
  runId: string;
  status: RunStatus;
  total: number;
  pending: number;
  running: number;
  done: number;
  errored: number;
}

/** The prompt version a run tests: version `version` of prompt family `family`. */
export interface PromptVersionRef {
  family: string;
  version: string;
}

/** `<family>/<version>`: how a prompt version is written in links, the CLI and lookup keys. */
export const versionId = (ref: PromptVersionRef): string => `${ref.family}/${ref.version}`;

/** Parses `<family>/<version>`; null unless it is exactly two non-empty parts. */
export function parseVersionId(value: string | null | undefined): PromptVersionRef | null {
  const m = /^([^/\s]+)\/([^/\s]+)$/.exec(value ?? "");
  return m ? { family: m[1]!, version: m[2]! } : null;
}

/** Whether a version's file still matches what a run snapshotted. */
export type PromptState = "unchanged" | "edited" | "missing";
/** A prompt version a run played or was judged against, with its state. */
export interface PromptUse extends PromptVersionRef {
  state: PromptState;
}

export interface RunSummary {
  id: string;
  label: string;
  model: string;
  status: RunStatus;
  samplesPerScenario: number;
  baselineRunId: string | null;
  /** The prompt version under test; null for a model run. */
  prompt: PromptVersionRef | null;
  /** sha256 of the tested version's text as the run snapshotted it; null for a model run. */
  promptHash: string | null;
  createdAt: string;
  /** Id of the user who started the run. */
  createdBy: string;
  progress: RunProgress;
}

export interface RoleUsage extends Usage {
  calls: number;
}

/** `id` is the conversation key (ids.ts `conversationKey`): the run, scenario and sample in one token. */
export interface ConversationDetail {
  id: string;
  runId: string;
  scenarioId: string;
  sampleIndex: number;
  status: ConversationStatus;
  error: string | null;
  turns: { role: "user" | "assistant"; content: string }[];
  stopReason: string | null;
  reportedModel: string | null;
  usage: Record<"underTest" | "simulator" | "judge", RoleUsage> | null;
  /** USD; null when the gateway reported no cost for at least one call. */
  cost: { underTest: number | null; simulator: number | null; judge: number | null };
  /** Wall-clock milliseconds from the first model call to the last judge call of the conversation. */
  latencyMs: number | null;
  /**
   * One verdict per graded criterion, in rubric order. `source` tells the judge's verdicts from a check's; a check
   * verdict has an empty `reason` and its `detail` (checks.ts) says why.
   */
  judgements: { criterionId: string; verdict: "pass" | "fail" | "n/a"; reason: string; source: VerdictSource; detail: CheckDetail | null }[];
}

export interface RunScenarioDetail {
  scenarioId: string;
  scenario: Scenario;
  /** The prompt family and version the model under test played ("" when the family did not exist). */
  promptFamily: string;
  promptVersion: string;
  /** The family version the judge graded against (the current one when the run started). */
  judgePromptVersion: string;
  /** What the model under test got (the text of `promptVersion`). */
  systemPrompt: string;
  /** What the judge got: always the family's current version when the run started. */
  judgeSystemPrompt: string;
  /** sha256 of the scenario JSON. */
  scenarioHash: string;
  /** sha256 of `systemPrompt`. */
  promptHash: string;
}

export interface RunDetail extends RunSummary {
  modelParams: Record<string, unknown>;
  simulator: { model: string; params: Record<string, unknown> };
  judge: { model: string; params: Record<string, unknown> };
  scenarios: RunScenarioDetail[];
  conversations: ConversationDetail[];
}

/** A run in the list as the API serves it: `promptState` is the tested version's state (null for a model run). */
export interface RunSummaryView extends RunSummary {
  /** Display name of the user who started the run; null when their user record is gone. */
  startedBy: string | null;
  promptState: PromptState | null;
}

/**
 * A run as the API serves it. `promptsPlayed` / `judgedAgainst` list each distinct family version the model
 * played / the judge graded against (one entry for a prompt-version run), with its state.
 */
export interface RunDetailView extends Omit<RunDetail, "scenarios"> {
  startedBy: string | null;
  promptState: PromptState | null;
  promptsPlayed: PromptUse[];
  judgedAgainst: PromptUse[];
  scenarios: (RunScenarioDetail & { promptState: PromptState; judgePromptState: PromptState })[];
}

export interface CreateRunInput {
  label?: string;
  model: string;
  params?: Record<string, unknown>;
  /** Simulated-user model; omit for the SIMULATOR_MODEL default. */
  simulatorModel?: string;
  /** Judge model; omit for the JUDGE_MODEL default. */
  judgeModel?: string;
  /** Omit for all scenarios. */
  category?: string;
  samplesPerScenario: number;
  baselineRunId?: string | null;
  /**
   * Test version `version` of prompt family `family`: only that family's scenarios run, the model under test gets
   * that version and the judge the family's current version. The version must exist and differ from the current one.
   */
  prompt?: PromptVersionRef;
  /**
   * Also create a comparison run playing this version of `prompt.family` (current, or any other version) with
   * identical settings and the same scenarios, and link the tested run to it as baseline. Only valid with `prompt`;
   * must differ from `prompt.version`; mutually exclusive with `baselineRunId`.
   */
  compareVersion?: string;
}
