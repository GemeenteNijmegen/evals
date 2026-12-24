import type { BlobStore } from "../blob/store.ts";
import { keys } from "../blob/keys.ts";
import { fieldError, type FieldErrors } from "./errors.ts";
import { chooseRoleModels, requireGateway, type AppConfig } from "./config.ts";
import type { DocCache } from "./doc-cache.ts";
import { SCHEMA_VERSION, cancelledDocSchema, runDocSchema, type RunDoc } from "./documents.ts";
import { createGatewayClient, type GatewayClient } from "./gateway.ts";
import { newRunId, type ConversationRef } from "./ids.ts";
import { failConversation, markRetrying, playAndGrade, unmarkRetrying, type ConversationJob } from "./play-and-grade.ts";
import type { ModelSpec } from "./player.ts";
import { MAX_CONVERSATIONS } from "./limits.ts";
import { unknownParams, unknownParamsError } from "./model-params.ts";
import { resumeRuns } from "./resume.ts";
import { createRunStore, RUN_ID, type RunStore } from "./run-store.ts";
import { createInProcessQueue, type InProcessQueue, type WorkQueue } from "./work-queue.ts";
import type { CreateRunInput, PromptVersionRef, RunDetail, RunProgress, RunSummary } from "./run-types.ts";
import type { InvalidFile, Scenario } from "./schema.ts";
import type { PromptStore, ScenarioStore } from "./store.ts";
import { scenarioHash, sha256 } from "./hash.ts";
import { resolveSystemPrompts } from "./prompt-resolution.ts";

/** A validated run request with everything snapshotted, ready to be written as a `run.json`. */
interface RunPlan {
  label: string;
  model: string;
  params: Record<string, unknown>;
  baselineRunId: string | null;
  prompt: PromptVersionRef | null;
  snapshots: RunDoc["scenarios"];
  samplesPerScenario: number;
  llm: { simulator: ModelSpec; judge: ModelSpec };
}

/** The run request is invalid; `errors` is keyed by field name. */
/** The work queue did not accept the jobs of a run or a retry (SQS unavailable); nothing was started. */
export class QueueError extends Error {
  constructor(readonly detail: string) {
    super(`the work queue did not accept the jobs: ${detail}`);
    this.name = "QueueError";
  }
}

export class RunInputError extends Error {
  errors: FieldErrors;
  constructor(errors: FieldErrors) {
    super("invalid run request");
    this.name = "RunInputError";
    this.errors = errors;
  }
}

/**
 * Run engine: creates runs (snapshotting scenarios and prompts into `run.json`), plays their conversations through a
 * work queue and stores each result as a conversation file. No HTTP knowledge; the server and the CLI both drive it
 * through this interface.
 *
 * Concurrency: `config.concurrency` is the number of conversations in flight engine-wide. A conversation makes its
 * gateway calls one after another, so concurrent gateway calls never exceed the limit.
 *
 * A job is `(runId, scenarioId, sampleIndex)` and `playAndGrade` writes the conversation file create-only, so a
 * duplicate job is a no-op. Nothing but the store is relied on across requests: Retry failed overwrites each errored
 * file with a `retrying` marker (overwrite-if-unchanged) before enqueueing, and `playAndGrade` replaces the marker.
 * At creation, with the in-process queue only (an external queue is durable), `resumeRuns` enqueues the missing and retrying conversations of runs that are not done or cancelled
 * (several instances on one store each resume them; results stay correct, interrupted work may be paid for per instance).
 * Cancel writes `cancelled.json`; `playAndGrade` then starts nothing for the run and stops what it is playing before the next turn.
 */
export interface RunEngine {
  /**
   * Validates, snapshots and stores the run and queues its conversations. Throws RunInputError / ConfigError.
   * With `input.compareVersion`, two runs with identical settings are created, both or neither, the comparison run
   * first (playing `compareVersion` of the tested family) and then the tested-version run with `baselineRunId` set to
   * it. `id` is always the run the input describes (the tested run when `compareVersion`); `baselineId` is the paired
   * comparison run, or null for a single run. `userId` is recorded as `createdBy`.
   */
  createRun(input: CreateRunInput, userId: string): Promise<{ id: string; baselineId: string | null }>;
  /** Newest first; `invalid` lists run or conversation documents that did not parse (they are skipped). */
  listRuns(): Promise<{ runs: RunSummary[]; invalid: InvalidFile[] }>;
  getRun(id: string): Promise<RunDetail | undefined>;
  /** How many runs played each version of a family. */
  promptRunCounts(family: string): Promise<Record<string, number>>;
  progress(id: string): Promise<RunProgress | undefined>;
  /**
   * Replays the errored conversations of a finished run and queues them; each errored file is replaced only if it is
   * unchanged. Refused while the run still has conversations to play, and when it has nothing errored.
   */
  retryFailed(id: string): Promise<{ ok: true; count: number } | { ok: false; reason: "not_found" | "running" | "cancelled" | "nothing_to_retry" }>;
  /**
   * Cancels a running run: no new conversation starts, those in flight stop before their next turn. Cancelling a cancelled
   * run is a no-op; a finished run cannot be cancelled.
   */
  cancel(id: string, userId: string): Promise<{ ok: true } | { ok: false; reason: "not_found" | "not_running" }>;
  /** Stops starting new conversations and waits for those in flight. */
  close(): Promise<void>;
}

export function createRunEngine(deps: {
  config: AppConfig;
  store: BlobStore;
  cache?: DocCache;
  scenarios: ScenarioStore;
  prompts: PromptStore;
  /** Test/CLI seam; defaults to the configured gateway. */
  gateway?: GatewayClient;
  /**
   * Resume the unfinished runs of the store at creation (default true). A process that shares the store with a
   * live server (the CLI) must pass false, or it would play the server's in-flight conversations too.
   */
  resume?: boolean;
  /**
   * An external queue (SQS): this process only enqueues; a worker plays the jobs, so nothing is played or dead-lettered
   * here. Default: the in-process queue, played by this process.
   */
  queue?: WorkQueue<ConversationJob>;
}): RunEngine {
  const { config, store } = deps;
  let closed = false;
  const runs: RunStore = createRunStore({ store, cache: deps.cache });

  /** Jobs are `(runId, scenarioId, sampleIndex)`; the handler plays one through `playAndGrade`, which stores the result. */
  const local: InProcessQueue<ConversationJob> | undefined = deps.queue ? undefined : createInProcessQueue<ConversationJob>({
    concurrency: config.concurrency,
    onDeadLetter: async (job, error) => {
      if (await runs.getRunDoc(job.runId)) await failConversation(store, job, error instanceof Error ? error.message : String(error));
    },
  });
  const queue: WorkQueue<ConversationJob> = deps.queue ?? local!;
  local?.handle(async (job) => {
    const run = await runs.getRunDoc(job.runId);
    if (!run) throw new Error(`run ${job.runId} not found`);
    const base = deps.gateway ?? createGatewayClient(requireGateway(config));
    // After close() no further gateway calls start; the conversation stays without a file and is resumed at next boot.
    const gateway: GatewayClient = { complete: (req) => (closed ? Promise.reject(new Error("engine closed")) : base.complete(req)) };
    await playAndGrade({ store, gateway, run, closed: () => closed }, job);
  });

  const jobsOf = (run: RunDoc): ConversationJob[] =>
    [...run.scenarios]
      .sort((a, b) => (a.scenarioId < b.scenarioId ? -1 : 1))
      .flatMap((s) => Array.from({ length: run.samplesPerScenario }, (_, sampleIndex) => ({ runId: run.id, scenarioId: s.scenarioId, sampleIndex })));
  /**
   * Waits until the queue has accepted the jobs, so no work is left for after the response (Lambda Web Function). A
   * failure becomes a QueueError after `undo` has cleaned up what the failed enqueue left behind.
   */
  const deliver = async (jobs: ConversationJob[], undo: () => Promise<void>) => {
    try {
      await queue.enqueue(...jobs);
    } catch (e) {
      await undo().catch(() => {});
      throw new QueueError(e instanceof Error ? e.message : String(e));
    }
  };
  /** Cancels a run whose jobs could not be queued, so it does not stay "running" with nothing to play it (some of its jobs may have been sent: a worker skips a cancelled run). */
  const cancelUnqueued = async (userId: string, ...ids: string[]) => {
    for (const id of ids) await store.putIfAbsent(keys.runCancelled(id), JSON.stringify(cancelledDocSchema.parse({ schemaVersion: SCHEMA_VERSION, cancelledBy: userId, cancelledAt: new Date().toISOString() }), null, 2));
  };

  // Only the in-process queue forgets its jobs with the process; an external queue (SQS) is durable, so resuming there would only double its messages.
  const resumed: Promise<unknown> = deps.resume === false || deps.queue ? Promise.resolve() : resumeRuns(store, queue, deps.cache);
  resumed.catch(() => {});

  /**
   * Validates `input` and snapshots what a run needs, without writing anything. Throws RunInputError. `opts`
   * is internal (not part of CreateRunInput): the explicit label to use instead of `input.label`, and, for the
   * comparison half of a pair, the already validated prompt version to play instead of `input.prompt`.
   */
  async function planRun(input: CreateRunInput, opts: { label?: string; prompt?: PromptVersionRef } = {}): Promise<RunPlan> {
    const errors: FieldErrors = {};
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (!model) errors.model = fieldError("required", "choose a model");
    const params = input.params ?? {};
    if (!params || typeof params !== "object" || Array.isArray(params)) errors.params = fieldError("invalid_type", "must be a JSON object", { expected: "object" });
    else if (unknownParams(params).length) errors.params = unknownParamsError(unknownParams(params));
    if (!Number.isInteger(input.samplesPerScenario) || input.samplesPerScenario < 1 || input.samplesPerScenario > 100) {
      errors.samplesPerScenario = fieldError("invalid_value", "must be a whole number from 1 to 100", { min: 1, max: 100 });
    }
    const baselineRunId = input.baselineRunId ?? null;
    if (baselineRunId !== null && !(typeof baselineRunId === "string" && RUN_ID.test(baselineRunId) && (await runs.getRunDoc(baselineRunId)))) {
      errors.baselineRunId = fieldError("unknown_run", "baseline run does not exist");
    }
    if (input.category !== undefined && typeof input.category !== "string") errors.category = fieldError("invalid_type", "must be text", { expected: "string" });

    const roles = chooseRoleModels(config, input);
    Object.assign(errors, roles.errors);
    requireGateway(config);
    const llm = { simulator: roles.simulator, judge: roles.judge };
    const all = (await deps.scenarios.list()).scenarios;
    const usingPrompt = (scenarios: Scenario[], promptId: string | undefined) => (promptId === undefined ? scenarios : scenarios.filter((s) => s.systemPrompt === promptId));
    const inCategory = input.category ? all.filter((s) => s.category === input.category) : all;
    if (!errors.category && inCategory.length === 0) {
      errors.category = input.category
        ? fieldError("no_scenarios", `no scenarios in category "${input.category}"`, { category: input.category })
        : fieldError("no_scenarios", "there are no scenarios to run");
    }

    let prompt: PromptVersionRef | null = opts.prompt ?? null;
    if (!opts.prompt && input.prompt !== undefined) {
      const given = (input.prompt ?? {}) as Partial<PromptVersionRef>;
      const { family, version } = given;
      if (typeof family !== "string" || !family || typeof version !== "string" || !version) {
        errors.prompt = fieldError("required", "choose the prompt family and the version to test");
      } else {
        const fam = await deps.prompts.getFamily(family);
        if (!fam) errors.prompt = fieldError("unknown_prompt_family", `prompt family "${family}" does not exist`, { family });
        else if (!fam.versions.some((v) => v.id === version)) errors.prompt = fieldError("unknown_version", `version "${version}" does not exist in prompt family "${family}"`, { version, family });
        else if (version === fam.current) errors.prompt = fieldError("current_version", `version "${version}" is the current version; the version under test must differ (use a model run to test the current version)`, { version });
        else if (!errors.category && usingPrompt(inCategory, family).length === 0) {
          errors.prompt = fieldError("no_scenarios", `no scenarios${input.category ? ` in category "${input.category}"` : ""} use prompt family "${family}"`, { family, ...(input.category ? { category: input.category } : {}) });
        } else {
          prompt = { family, version };
        }
      }
    }
    if (Object.keys(errors).length) throw new RunInputError(errors);
    const selected = usingPrompt(inCategory, prompt?.family);
    const count = selected.length * input.samplesPerScenario * (input.compareVersion ? 2 : 1);
    if (count > MAX_CONVERSATIONS) {
      const message = `this would play ${count} conversations; a run can have at most ${MAX_CONVERSATIONS}`;
      throw new RunInputError({ samplesPerScenario: fieldError("too_many_conversations", message, { count, max: MAX_CONVERSATIONS }) });
    }

    const snapshots = await Promise.all(
      selected.map(async (scenario) => {
        const { family: promptFamily, version: promptVersion, judgeVersion: judgePromptVersion, systemPrompt, judgeSystemPrompt } = await resolveSystemPrompts(deps.prompts, scenario.systemPrompt, prompt?.version);
        return {
          scenarioId: scenario.id,
          scenario,
          promptFamily,
          promptVersion,
          judgePromptVersion,
          systemPrompt,
          judgeSystemPrompt,
          scenarioHash: scenarioHash(scenario),
          promptHash: sha256(systemPrompt),
        };
      }),
    );

    return { label: opts.label ?? defaultLabel(input), model, params, baselineRunId, prompt, snapshots, samplesPerScenario: input.samplesPerScenario, llm };
  }

  /** The label given in the input, else the model and the current time. */
  function defaultLabel(input: CreateRunInput): string {
    const given = typeof input.label === "string" ? input.label.trim() : "";
    const model = typeof input.model === "string" ? input.model.trim() : "";
    return given || `${model} ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
  }

  /** Writes `run.json`, once. */
  async function insertRun(plan: RunPlan, baselineRunId: string | null, userId: string): Promise<RunDoc> {
    const { label, model, params, prompt, snapshots, samplesPerScenario, llm } = plan;
    const run: RunDoc = runDocSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id: newRunId(),
      label,
      model,
      modelParams: params,
      simulator: llm.simulator,
      judge: llm.judge,
      samplesPerScenario,
      baselineRunId,
      prompt,
      scenarios: snapshots,
      createdBy: userId,
      createdAt: new Date().toISOString(),
    });
    if (!(await store.putIfAbsent(keys.run(run.id), JSON.stringify(run, null, 2)))) throw new Error(`run ${run.id} already exists`);
    return run;
  }

  async function createRun(input: CreateRunInput, userId: string): Promise<{ id: string; baselineId: string | null }> {
    await resumed;
    if (input.compareVersion === undefined || input.compareVersion === null) {
      const plan = await planRun(input);
      const run = await insertRun(plan, plan.baselineRunId, userId);
      await deliver(jobsOf(run), () => cancelUnqueued(userId, run.id));
      return { id: run.id, baselineId: null };
    }
    const errors: FieldErrors = {};
    const compareVersion = input.compareVersion;
    if (typeof compareVersion !== "string" || !compareVersion) errors.compareVersion = fieldError("required", "choose the version to compare against");
    else if (input.prompt === undefined) errors.compareVersion = fieldError("compare_version_without_prompt", "only valid together with a prompt version");
    else if (input.baselineRunId !== undefined && input.baselineRunId !== null) errors.compareVersion = fieldError("compare_version_with_baseline", "cannot be combined with baselineRunId");
    else if (input.prompt?.version === compareVersion) errors.compareVersion = fieldError("compare_version_same", "must differ from the version under test");

    // Validate both halves before writing anything. The comparison run has identical settings and plays
    // `compareVersion`; the judge gets the current version in both.
    const base = defaultLabel(input);
    let testedPlan: RunPlan | undefined;
    try {
      testedPlan = await planRun(input);
    } catch (e) {
      if (!(e instanceof RunInputError)) throw e;
      Object.assign(errors, e.errors, errors.compareVersion ? { compareVersion: errors.compareVersion } : {});
    }
    if (testedPlan && !errors.compareVersion) {
      const fam = await deps.prompts.getFamily(testedPlan.prompt!.family);
      if (!fam?.versions.some((v) => v.id === compareVersion)) {
        const family = testedPlan.prompt!.family;
        errors.compareVersion = fieldError("unknown_version", `version "${compareVersion}" does not exist in prompt family "${family}"`, { version: compareVersion as string, family });
      }
    }
    if (Object.keys(errors).length) throw new RunInputError(errors);
    const tested = testedPlan!;
    // Both runs carry the same label; the UI tells them apart by their prompt version.
    tested.label = base;
    const comparisonPlan = await planRun({ ...input, prompt: undefined, baselineRunId: null }, { label: base, prompt: { family: tested.prompt!.family, version: compareVersion } });
    // Both runs or neither: when the second write fails the first is removed. They are queued only after both exist, comparison run first.
    const comparison = await insertRun(comparisonPlan, null, userId);
    let testedRun: RunDoc;
    try {
      testedRun = await insertRun(tested, comparison.id, userId);
    } catch (e) {
      await store.delete(keys.run(comparison.id)).catch(() => {});
      throw e;
    }
    await deliver([...jobsOf(comparison), ...jobsOf(testedRun)], () => cancelUnqueued(userId, comparison.id, testedRun.id));
    return { id: testedRun.id, baselineId: comparison.id };
  }

  return {
    createRun,

    async listRuns() {
      await resumed;
      return runs.listRuns();
    },

    async getRun(id) {
      await resumed;
      return runs.getRun(id);
    },

    promptRunCounts: (family) => runs.promptRunCounts(family),

    async progress(id) {
      return (await this.getRun(id))?.progress;
    },

    async retryFailed(id) {
      await resumed;
      const run = await runs.getRun(id);
      if (!run) return { ok: false, reason: "not_found" };
      if (run.status === "cancelled") return { ok: false, reason: "cancelled" };
      if (run.progress.pending + run.progress.running > 0) return { ok: false, reason: "running" };
      const errored = (await runs.errored(id)) ?? [];
      if (!errored.length) return { ok: false, reason: "nothing_to_retry" };
      // Marked in the store first: whoever loses the overwrite-if-unchanged race leaves that conversation to the winner.
      const marked: ConversationRef[] = [];
      for (const { ref, etag, doc } of errored) if (await markRetrying(store, ref, etag, doc)) marked.push(ref);
      // A failed send leaves no `retrying` marker without a job: the errored files are put back (a job that did get sent still wins).
      await deliver(marked, async () => {
        for (const { ref, doc } of errored) if (marked.includes(ref)) await unmarkRetrying(store, ref, doc);
      });
      return { ok: true, count: marked.length };
    },

    async cancel(id, userId) {
      await resumed;
      const run = await runs.getRun(id);
      if (!run) return { ok: false, reason: "not_found" };
      if (run.status === "cancelled") return { ok: true };
      if (run.status === "done") return { ok: false, reason: "not_running" };
      const doc = cancelledDocSchema.parse({ schemaVersion: SCHEMA_VERSION, cancelledBy: userId, cancelledAt: new Date().toISOString() });
      await store.putIfAbsent(keys.runCancelled(id), JSON.stringify(doc, null, 2));
      return { ok: true };
    },

    async close() {
      closed = true;
      await local?.close();
    },
  };
}
