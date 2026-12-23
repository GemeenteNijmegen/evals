import type { BlobStore } from "../blob/store.ts";
import type { GatewayClient } from "../core/gateway.ts";
import { failConversation, playAndGrade, type ConversationJob } from "../core/play-and-grade.ts";
import { createRunStore } from "../core/run-store.ts";
import { MAX_ATTEMPTS } from "../core/work-queue.ts";

/** The part of an SQS event source mapping event the handlers read. */
export interface SqsEvent {
  Records: { messageId: string; body: string }[];
}

/** Partial batch response: only the listed messages go back to the queue. Needs `ReportBatchItemFailures` on the mapping. */
export interface SqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

function parseJob(body: string): ConversationJob {
  const j = JSON.parse(body) as Partial<ConversationJob>;
  if (typeof j.runId !== "string" || typeof j.scenarioId !== "string" || !Number.isInteger(j.sampleIndex)) throw new Error("not a conversation job");
  return { runId: j.runId, scenarioId: j.scenarioId, sampleIndex: j.sampleIndex! };
}

/**
 * Worker Lambda (Event Function on the work queue): plays and grades each message's conversation. A message that
 * throws is reported as failed, so SQS redelivers it after the visibility timeout until `maxReceiveCount`, then redrives it
 * to the dead-letter queue. Playing is idempotent, so redelivery is harmless.
 */
export function createWorkerHandler(deps: { store: BlobStore; gateway: GatewayClient }): (event: SqsEvent) => Promise<SqsBatchResponse> {
  const runs = createRunStore({ store: deps.store });
  return async (event) => {
    const results = await Promise.allSettled(
      event.Records.map(async (record) => {
        const job = parseJob(record.body);
        const run = await runs.getRunDoc(job.runId);
        if (!run) throw new Error(`run ${job.runId} not found`);
        await playAndGrade({ store: deps.store, gateway: deps.gateway, run }, job);
      }),
    );
    const batchItemFailures: { itemIdentifier: string }[] = [];
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        console.error(`conversation job ${event.Records[i]!.messageId} failed`, r.reason);
        batchItemFailures.push({ itemIdentifier: event.Records[i]!.messageId });
      }
    });
    return { batchItemFailures };
  };
}

/**
 * Dead-letter Lambda: the work queue's redrive target. Stores each exhausted job as an errored conversation so the run can
 * finish (Retry failed can replay it). Does nothing when the conversation already has a file or the run is gone; a
 * message that is not a job is dropped. A store error throws, so the message stays in the dead-letter queue.
 */
export function createDeadLetterHandler(deps: { store: BlobStore }): (event: SqsEvent) => Promise<void> {
  const runs = createRunStore({ store: deps.store });
  return async (event) => {
    for (const record of event.Records) {
      let job: ConversationJob;
      try {
        job = parseJob(record.body);
      } catch {
        console.error(`dead-letter message ${record.messageId} is not a conversation job; dropped`);
        continue;
      }
      if (!(await runs.getRunDoc(job.runId))) continue;
      await failConversation(deps.store, job, `Failed after ${MAX_ATTEMPTS} attempts (see the worker logs).`);
    }
  };
}
