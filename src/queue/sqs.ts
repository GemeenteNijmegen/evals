import type { CredentialsProvider } from "../blob/credentials.ts";
import { MAX_ATTEMPTS, type WorkQueue } from "../core/work-queue.ts";
import { SqsClient } from "./sqs-client.ts";

interface CommonOptions {
  queueUrl: string;
  region?: string;
  credentials?: CredentialsProvider;
  fetch?: typeof fetch;
}

/** The WorkQueue of the web process, whose `enqueue` always returns a promise. `handle` is not used. */
export interface SqsSender<J> extends WorkQueue<J> {
  enqueue(...jobs: J[]): Promise<void>;
}

/** Messages per SendMessageBatch, the SQS maximum. */
const BATCH_SIZE = 10;

/**
 * The WorkQueue the web process uses with SQS: `enqueue` sends the jobs in batches, one batch at a time, and stops at the
 * first that fails. Delivery, retries with backoff and dead-lettering belong to SQS and the worker Lambda (event source
 * mapping, maxReceiveCount, redrive), so `handle` is rejected here.
 */
export function createSqsSender<J>(opts: CommonOptions): SqsSender<J> {
  const client = new SqsClient(opts);
  return {
    async enqueue(...jobs) {
      for (let i = 0; i < jobs.length; i += BATCH_SIZE) {
        await client.sendBatch(jobs.slice(i, i + BATCH_SIZE).map((job) => JSON.stringify(job)));
      }
    },
    handle() {
      throw new Error("With the SQS queue, jobs are handled by the worker function, not in this process.");
    },
  };
}

export interface SqsPollingQueue<J> extends WorkQueue<J> {
  /** Resolves once nothing is queued, waiting to retry or in flight (the queue is empty and no handler runs). */
  idle(): Promise<void>;
  /** Stops polling; waits for handlers in flight. */
  close(): Promise<void>;
}

/**
 * A WorkQueue over a real or emulated SQS queue that also consumes it: for local use against an emulator (ElasticMQ) and
 * for the contract suite. Same semantics as the worker Lambda: a handler that throws leaves the message to reappear
 * after `retryDelaySeconds(attempt)`, and the delivery that fails the `MAX_ATTEMPTS`th time dead-letters it. Unlike real
 * redrive, the consumer itself dead-letters (it still has the error): `onDeadLetter` is called and the message deleted.
 */
export function createSqsPollingQueue<J>(
  opts: CommonOptions & {
    /** Jobs handled at once. */
    concurrency: number;
    onDeadLetter: (job: J, error: unknown) => void | Promise<void>;
    /** Seconds before retry after failed delivery n (default 5 * 2^(n-1)). */
    retryDelaySeconds?: (attempt: number) => number;
    /** Long-poll wait per ReceiveMessage (default 20, the SQS maximum). */
    waitSeconds?: number;
    /** Visibility timeout for received messages; must exceed the longest conversation (default: the queue's). */
    visibilityTimeoutSeconds?: number;
  },
): SqsPollingQueue<J> {
  const client = new SqsClient(opts);
  const sender = createSqsSender<J>(opts);
  const retryDelay = opts.retryDelaySeconds ?? ((n) => 5 * 2 ** (n - 1));
  const inFlight = new Set<Promise<void>>();
  const sending = new Set<Promise<void>>();
  const abort = new AbortController();
  let handler: ((job: J) => Promise<void>) | undefined;
  let loop: Promise<void> | undefined;
  let closed = false;
  let slotFree: (() => void) | undefined;

  async function process(m: { receiptHandle: string; body: string; receiveCount: number }) {
    const job = JSON.parse(m.body) as J;
    try {
      await handler!(job);
      await client.delete(m.receiptHandle);
    } catch (error) {
      if (closed) return;
      if (m.receiveCount >= MAX_ATTEMPTS) {
        await Promise.resolve(opts.onDeadLetter(job, error)).catch(() => {});
        await client.delete(m.receiptHandle);
      } else {
        await client.changeVisibility(m.receiptHandle, retryDelay(m.receiveCount));
      }
    }
  }

  async function run() {
    while (!closed) {
      const free = opts.concurrency - inFlight.size;
      if (free <= 0) {
        await new Promise<void>((r) => (slotFree = r));
        continue;
      }
      let messages;
      try {
        messages = await client.receive({
          max: Math.min(10, free),
          waitSeconds: opts.waitSeconds ?? 20,
          ...(opts.visibilityTimeoutSeconds === undefined ? {} : { visibilityTimeoutSeconds: opts.visibilityTimeoutSeconds }),
          signal: abort.signal,
        });
      } catch {
        if (closed) return;
        await new Promise((r) => setTimeout(r, 1000)); // back off, then poll again
        continue;
      }
      for (const m of messages) {
        const p: Promise<void> = process(m)
          .catch(() => {}) // a failed delete or visibility change: SQS redelivers after the visibility timeout
          .finally(() => {
            inFlight.delete(p);
            slotFree?.();
          });
        inFlight.add(p);
      }
    }
  }

  return {
    enqueue(...jobs) {
      const sent = sender.enqueue(...jobs).finally(() => sending.delete(sent));
      sending.add(sent);
      return sent;
    },
    handle(h) {
      handler = h;
      loop ??= run();
    },
    async idle() {
      for (;;) {
        await Promise.all([...sending]);
        while (inFlight.size) await Promise.all([...inFlight]);
        const depth = await client.depth();
        if (depth === 0 && inFlight.size === 0) return;
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    async close() {
      closed = true;
      abort.abort();
      slotFree?.();
      await loop?.catch(() => {});
      await Promise.all([...inFlight]);
    },
  };
}
