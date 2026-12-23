/**
 * Work queue port with SQS semantics: at-least-once delivery; a handler that throws is retried with backoff up
 * to `MAX_ATTEMPTS` deliveries, after which the job is dead-lettered. Handlers must be idempotent.
 */
export interface WorkQueue<J> {
  enqueue(job: J): void;
  /**
   * Resolves once every job enqueued so far has been accepted by the queue. Backends that hand jobs over over the network
   * (SQS) implement it so a caller that must do no work after its response (a Lambda Web Function) can wait; in-process
   * queues accept jobs synchronously and omit it.
   */
  flush?(): Promise<void>;
  /** Sets the handler every job is delivered to. */
  handle(handler: (job: J) => Promise<void>): void;
}

export const MAX_ATTEMPTS = 3;

export interface InProcessQueue<J> extends WorkQueue<J> {
  /** Resolves once nothing is queued, waiting to retry or in flight. */
  idle(): Promise<void>;
  /** Stops delivering; waits for handlers in flight. */
  close(): Promise<void>;
}

export function createInProcessQueue<J>(opts: {
  /** Jobs handled at once. */
  concurrency: number;
  /** Delay before retry n is `backoffMs * 2^(n-1)` (default 500). */
  backoffMs?: number;
  /** Called with the job and last error after the final failed attempt. */
  onDeadLetter: (job: J, error: unknown) => void | Promise<void>;
}): InProcessQueue<J> {
  const backoffMs = opts.backoffMs ?? 500;
  const waiting: { job: J; attempt: number }[] = [];
  const inFlight = new Set<Promise<void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const idleWaiters: (() => void)[] = [];
  let handler: ((job: J) => Promise<void>) | undefined;
  let closed = false;

  const busy = () => waiting.length > 0 || inFlight.size > 0 || timers.size > 0;
  const settleIdle = () => {
    if (!busy()) idleWaiters.splice(0).forEach((r) => r());
  };

  function pump() {
    while (handler && !closed && inFlight.size < opts.concurrency && waiting.length) {
      const { job, attempt } = waiting.shift()!;
      const p: Promise<void> = handler(job)
        .catch(async (error) => {
          if (closed) return;
          if (attempt >= MAX_ATTEMPTS) {
            await Promise.resolve(opts.onDeadLetter(job, error)).catch(() => {});
            return;
          }
          const timer = setTimeout(() => {
            timers.delete(timer);
            waiting.push({ job, attempt: attempt + 1 });
            pump();
          }, backoffMs * 2 ** (attempt - 1));
          timers.add(timer);
        })
        .finally(() => {
          inFlight.delete(p);
          pump();
          settleIdle();
        });
      inFlight.add(p);
    }
  }

  return {
    enqueue(job) {
      waiting.push({ job, attempt: 1 });
      pump();
    },
    handle(h) {
      handler = h;
      pump();
    },
    idle: () => (busy() ? new Promise<void>((r) => idleWaiters.push(r)) : Promise.resolve()),
    async close() {
      closed = true;
      waiting.length = 0;
      timers.forEach(clearTimeout);
      timers.clear();
      await Promise.all([...inFlight]);
      settleIdle();
    },
  };
}
