import type { BlobStore } from "../blob/store.ts";
import type { DocCache } from "./doc-cache.ts";
import type { ConversationJob } from "./play-and-grade.ts";
import { createRunStore } from "./run-store.ts";
import type { WorkQueue } from "./work-queue.ts";

/**
 * Resume: lists the runs that are neither done nor cancelled and enqueues their unfinished conversations, i.e. those
 * with no file yet and those Retry failed marked `retrying`. Everything is read from the store, so it works for any
 * queue backend and from any process; the run engine calls it at startup for the in-process queue only, whose jobs die with the process (SQS keeps its messages). Several instances may resume
 * the same runs: jobs are idempotent (`playAndGrade` writes create-only or against the retrying marker's ETag), so
 * each conversation file is still written once; the cost is that a conversation in flight elsewhere may be played
 * again, once per extra instance. Returns the number of jobs enqueued.
 */
export async function resumeRuns(store: BlobStore, queue: Pick<WorkQueue<ConversationJob>, "enqueue">, cache?: DocCache): Promise<number> {
  let n = 0;
  for (const { missing } of await createRunStore({ store, cache }).unfinished()) {
    for (const ref of missing) {
      queue.enqueue({ runId: ref.runId, scenarioId: ref.scenarioId, sampleIndex: ref.sampleIndex });
      n++;
    }
  }
  return n;
}
