/** Polls `fetchOnce` every 3 s until it resolves true (finished), pausing while the tab is hidden. */
export const POLL_INTERVAL_MS = 3000;

/** Browser bits the poller needs, injectable for tests. */
export interface PollEnv {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  isHidden(): boolean;
  /** Calls `fn` whenever tab visibility changes; returns the unsubscribe. */
  onVisibilityChange(fn: () => void): () => void;
}

const browserEnv = (): PollEnv => ({
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (id) => window.clearTimeout(id as number),
  isHidden: () => document.hidden,
  onVisibilityChange: (fn) => {
    document.addEventListener("visibilitychange", fn);
    return () => document.removeEventListener("visibilitychange", fn);
  },
});

/**
 * `fetchOnce` resolves true once the thing polled is finished; a rejection is ignored and polling goes on.
 * While hidden nothing is scheduled; becoming visible fetches at once. Returns a function that stops it.
 */
export function startPolling(fetchOnce: () => Promise<boolean>, env: PollEnv = browserEnv()): () => void {
  let timer: unknown;
  let stopped = false;
  let inFlight = false;
  let unwatch: (() => void) | undefined;

  const stop = () => {
    stopped = true;
    if (timer !== undefined) env.clearTimeout(timer);
    timer = undefined;
    unwatch?.();
  };
  const schedule = () => {
    if (stopped || env.isHidden()) return;
    timer = env.setTimeout(tick, POLL_INTERVAL_MS);
  };
  const tick = async () => {
    timer = undefined;
    if (stopped || inFlight) return;
    inFlight = true;
    let finished = false;
    try {
      finished = await fetchOnce();
    } catch {
      // transient; the next tick tries again
    } finally {
      inFlight = false;
    }
    if (finished) return stop();
    schedule();
  };

  unwatch = env.onVisibilityChange(() => {
    if (stopped) return;
    if (env.isHidden()) {
      if (timer !== undefined) env.clearTimeout(timer);
      timer = undefined;
    } else if (timer === undefined && !inFlight) {
      void tick();
    }
  });
  schedule();
  return stop;
}
