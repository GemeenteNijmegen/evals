import { keys } from "../blob/keys.ts";
import type { BlobStore } from "../blob/store.ts";
import { SCHEMA_VERSION, conversationDocSchema, type ConversationDoc, type RunDoc } from "./documents.ts";
import type { GatewayClient } from "./gateway.ts";
import { gradeConversation, stopOnFailPredicate, type GradedVerdict } from "./grading.ts";
import type { ConversationRef } from "./ids.ts";
import { CancelledError, emptyPerRole, playConversation, type ModelSpec, type PerRole } from "./player.ts";

/** A unit of work: one conversation of a run. */
export interface ConversationJob {
  runId: string;
  scenarioId: string;
  sampleIndex: number;
}

export type ConversationOutcome =
  | { status: "done"; turns: any[]; stopReason: string; reportedModel: string | null }
  | { status: "errored"; error: string };

export interface PlayedConversation {
  outcome: ConversationOutcome;
  verdicts: GradedVerdict[];
  totals: PerRole;
  latencyMs: number;
}

/** What `playAndGrade` did: played and stored, found the work already done, or skipped a cancelled run. */
export type PlayResult = "written" | "exists" | "cancelled";

/** The stored file of a conversation. `"invalid"` is a file that does not parse: it is never replaced. */
async function readExisting(store: BlobStore, key: string): Promise<{ etag: string; doc: ConversationDoc } | undefined | "invalid"> {
  const f = await store.get(key);
  if (!f) return undefined;
  try {
    const r = conversationDocSchema.safeParse(JSON.parse(f.body));
    return r.success ? { etag: f.etag, doc: r.data } : "invalid";
  } catch {
    return "invalid";
  }
}

/**
 * Plays and grades one conversation of a run and stores it. Idempotent, so a duplicate delivery or a resume after a
 * restart is harmless: when the conversation has a final file (done or errored) nothing is played (no gateway call)
 * and nothing is written. A cancelled run (`cancelled.json`) starts nothing, and a conversation in flight stops before
 * its next turn and is not stored. The write is create-only, so of two
 * concurrent duplicates only the first result is kept. When the file is a `retrying` marker (Retry failed) it is
 * replaced with an overwrite-if-unchanged write against the marker's ETag, so again only one result is kept.
 *
 * A failure while playing or grading is stored as an `errored` conversation rather than thrown.
 */
export async function playAndGrade(
  deps: {
    store: BlobStore;
    gateway: GatewayClient;
    run: RunDoc;
    /** True once the process is shutting down: an errored result is then not stored (the conversation stays missing or retrying and is resumed later). */
    closed?: () => boolean;
  },
  job: ConversationJob,
): Promise<PlayResult> {
  const { store, run } = deps;
  const cancelled = async () => (await store.get(keys.runCancelled(job.runId))) !== undefined;
  if (await cancelled()) return "cancelled";
  const key = keys.conversation(job.runId, job.scenarioId, job.sampleIndex);
  const existing = await readExisting(store, key);
  if (existing === "invalid" || (existing && existing.doc.status !== "retrying")) return "exists";
  const snap = run.scenarios.find((s) => s.scenarioId === job.scenarioId);
  if (!snap) throw new Error(`scenario ${job.scenarioId} is not part of the run`);

  const played = await play(run, snap, deps.gateway, cancelled);
  if (played === "cancelled") return "cancelled";
  const doc = conversationDoc(job, played);
  if (doc.status === "errored" && deps.closed?.()) return "exists";
  return (await write(store, key, doc, existing?.etag)) ? "written" : "exists";
}

/**
 * Retry failed, for one conversation: overwrites the errored file (read with `etag`) with a `retrying` marker, so the
 * store itself says the conversation is pending again. Overwrite-if-unchanged: of two instances retrying the same
 * run only one gets `true` and enqueues the job.
 */
export async function markRetrying(store: BlobStore, ref: ConversationRef, etag: string, errored: ConversationDoc): Promise<boolean> {
  const doc: ConversationDoc = { ...errored, status: "retrying", finishedAt: new Date().toISOString() };
  return store.putIfMatch(keys.conversation(ref.runId, ref.scenarioId, ref.sampleIndex), JSON.stringify(conversationDocSchema.parse(doc), null, 2), etag);
}

/** Undoes `markRetrying` when the job could not be queued: puts the errored document back, if the file is still the marker. Best effort: a job that did reach the queue and was played wins. */
export async function unmarkRetrying(store: BlobStore, ref: ConversationRef, errored: ConversationDoc): Promise<boolean> {
  const key = keys.conversation(ref.runId, ref.scenarioId, ref.sampleIndex);
  const existing = await readExisting(store, key);
  if (existing === "invalid" || !existing || existing.doc.status !== "retrying") return false;
  return store.putIfMatch(key, JSON.stringify(conversationDocSchema.parse(errored), null, 2), existing.etag);
}

/** A dead-lettered job: stores the conversation as errored so the run can finish. No-op when a final file is there already. */
export async function failConversation(store: BlobStore, job: ConversationJob, error: string): Promise<PlayResult> {
  const key = keys.conversation(job.runId, job.scenarioId, job.sampleIndex);
  const existing = await readExisting(store, key);
  if (existing === "invalid" || (existing && existing.doc.status !== "retrying")) return "exists";
  return (await write(store, key, erroredDoc(job, error), existing?.etag)) ? "written" : "exists";
}

async function write(store: BlobStore, key: string, doc: ConversationDoc, replaces: string | undefined): Promise<boolean> {
  const body = JSON.stringify(conversationDocSchema.parse(doc), null, 2);
  return replaces === undefined ? store.putIfAbsent(key, body) : store.putIfMatch(key, body, replaces);
}

const empty = { underTest: null, simulator: null, judge: null };

export function erroredDoc(job: ConversationJob, error: string, spent?: Pick<ConversationDoc, "usage" | "cost" | "latencyMs">): ConversationDoc {
  return { schemaVersion: SCHEMA_VERSION, runId: job.runId, scenarioId: job.scenarioId, sampleIndex: job.sampleIndex, status: "errored", error, turns: [], stopReason: null, reportedModel: null, usage: spent?.usage ?? null, cost: spent?.cost ?? empty, latencyMs: spent?.latencyMs ?? null, judgements: [], finishedAt: new Date().toISOString() };
}

function conversationDoc(job: ConversationJob, p: PlayedConversation): ConversationDoc {
  const role = (r: PerRole["underTest"]) => ({ calls: r.calls, ...r.usage });
  const usage = { underTest: role(p.totals.underTest), simulator: role(p.totals.simulator), judge: role(p.totals.judge) };
  const cost = { underTest: p.totals.underTest.cost, simulator: p.totals.simulator.cost, judge: p.totals.judge.cost };
  // An errored conversation keeps what was already spent.
  if (p.outcome.status === "errored") return erroredDoc(job, p.outcome.error, { usage, cost, latencyMs: p.latencyMs });
  return {
    schemaVersion: SCHEMA_VERSION,
    runId: job.runId,
    scenarioId: job.scenarioId,
    sampleIndex: job.sampleIndex,
    status: "done",
    error: null,
    turns: p.outcome.turns,
    stopReason: p.outcome.stopReason,
    reportedModel: p.outcome.reportedModel,
    usage,
    cost,
    latencyMs: p.latencyMs,
    judgements: p.verdicts.map((v) => ({ criterionId: v.criterionId, verdict: v.verdict, reason: v.reason, source: v.source, detail: v.detail as ConversationDoc["judgements"][number]["detail"] })),
    finishedAt: new Date().toISOString(),
  };
}

async function play(run: RunDoc, snap: RunDoc["scenarios"][number], gateway: GatewayClient, cancelled: () => Promise<boolean>): Promise<PlayedConversation | "cancelled"> {
  const totals: PerRole = emptyPerRole();
  const started = Date.now();
  try {
    const played = await playConversation({
      gateway,
      scenario: snap.scenario,
      systemPrompt: snap.systemPrompt,
      underTest: { model: run.model, params: run.modelParams } as ModelSpec,
      simulator: { model: run.simulator.model, params: run.simulator.params } as ModelSpec,
      totals,
      shouldStop: stopOnFailPredicate(snap.scenario),
      cancelled,
    });
    const verdicts = await gradeConversation({
      gateway,
      judge: { model: run.judge.model, params: run.judge.params } as ModelSpec,
      scenario: snap.scenario,
      systemPrompt: snap.judgeSystemPrompt,
      turns: played.turns,
      stopReason: played.stopReason,
      totals: totals.judge,
    });
    return { outcome: { status: "done", turns: played.turns, stopReason: played.stopReason, reportedModel: played.reportedModel }, verdicts, totals, latencyMs: Date.now() - started };
  } catch (e) {
    if (e instanceof CancelledError) return "cancelled";
    return { outcome: { status: "errored", error: e instanceof Error ? e.message : String(e) }, verdicts: [], totals, latencyMs: Date.now() - started };
  }
}
