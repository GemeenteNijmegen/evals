import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startPolling, type PollEnv } from "../web/src/poll.ts";

/** A fake clock and tab: timers fire only when the test advances them. */
function fakeEnv() {
  let hidden = false;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let now = 0;
  const visListeners = new Set<() => void>();
  const env: PollEnv = {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => void timers.delete(id as number),
    isHidden: () => hidden,
    onVisibilityChange: (fn) => {
      visListeners.add(fn);
      return () => void visListeners.delete(fn);
    },
  };
  return {
    env,
    pending: () => timers.size,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await new Promise((r) => setImmediate(r)); // let the awaited fetch settle
      }
      now = end;
    },
    async setHidden(h: boolean) {
      hidden = h;
      for (const l of [...visListeners]) l();
      await new Promise((r) => setImmediate(r));
    },
  };
}

describe("startPolling", () => {
  it("fetches every 3 s until the fetch reports finished", async () => {
    const f = fakeEnv();
    let calls = 0;
    startPolling(async () => ++calls >= 3, f.env);
    await f.advance(2999);
    assert.equal(calls, 0);
    await f.advance(1);
    assert.equal(calls, 1);
    await f.advance(3000);
    assert.equal(calls, 2);
    await f.advance(3000);
    assert.equal(calls, 3);
    await f.advance(30_000);
    assert.equal(calls, 3);
    assert.equal(f.pending(), 0);
  });

  it("pauses while the tab is hidden and fetches again at once when it becomes visible", async () => {
    const f = fakeEnv();
    let calls = 0;
    startPolling(async () => (calls++, false), f.env);
    await f.advance(3000);
    assert.equal(calls, 1);
    await f.setHidden(true);
    await f.advance(30_000);
    assert.equal(calls, 1);
    await f.setHidden(false);
    assert.equal(calls, 2);
    await f.advance(3000);
    assert.equal(calls, 3);
  });

  it("stop() ends polling", async () => {
    const f = fakeEnv();
    let calls = 0;
    const stop = startPolling(async () => (calls++, false), f.env);
    stop();
    await f.advance(10_000);
    assert.equal(calls, 0);
    await f.setHidden(false);
    assert.equal(calls, 0);
  });

  it("keeps polling after a failed fetch", async () => {
    const f = fakeEnv();
    let calls = 0;
    startPolling(async () => {
      if (++calls === 1) throw new Error("offline");
      return false;
    }, f.env);
    await f.advance(6000);
    assert.equal(calls, 2);
  });
});
