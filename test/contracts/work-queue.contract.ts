import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkQueue } from "../../src/core/work-queue.ts";

export interface QueueFixture {
  queue: WorkQueue<string>;
  /** Dead-lettered jobs with the error that sank them. */
  deadLetters: { job: string; error: unknown }[];
  /** Resolves once the queue has nothing queued, retrying or in flight. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** Contract every WorkQueue backend must satisfy (SQS semantics). */
export function workQueueContract(name: string, make: (opts: { concurrency: number }) => QueueFixture) {
  describe(`WorkQueue contract: ${name}`, () => {
    it("delivers an enqueued job to the handler", async () => {
      const f = make({ concurrency: 2 });
      const seen: string[] = [];
      f.queue.handle(async (job) => void seen.push(job));
      f.queue.enqueue("a");
      await f.idle();
      assert.deepEqual(seen, ["a"]);
      await f.close();
    });

    it("retries a throwing handler, then succeeds", async () => {
      const f = make({ concurrency: 1 });
      let calls = 0;
      f.queue.handle(async () => {
        if (++calls < 3) throw new Error("boom");
      });
      f.queue.enqueue("a");
      await f.idle();
      assert.equal(calls, 3);
      assert.deepEqual(f.deadLetters, []);
      await f.close();
    });

    it("dead-letters a job after 3 failed attempts", async () => {
      const f = make({ concurrency: 1 });
      let calls = 0;
      f.queue.handle(async () => {
        calls++;
        throw new Error("always");
      });
      f.queue.enqueue("a");
      await f.idle();
      assert.equal(calls, 3);
      assert.equal(f.deadLetters.length, 1);
      assert.equal(f.deadLetters[0]!.job, "a");
      assert.equal((f.deadLetters[0]!.error as Error).message, "always");
      await f.close();
    });

    it("never runs more jobs at once than the concurrency", async () => {
      const f = make({ concurrency: 2 });
      let active = 0;
      let peak = 0;
      f.queue.handle(async () => {
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
      });
      for (const j of "abcdef") f.queue.enqueue(j);
      await f.idle();
      assert.equal(peak, 2);
      await f.close();
    });

    it("delivers a job enqueued twice to the handler twice", async () => {
      const f = make({ concurrency: 1 });
      const seen: string[] = [];
      f.queue.handle(async (job) => void seen.push(job));
      f.queue.enqueue("a");
      f.queue.enqueue("a");
      await f.idle();
      assert.deepEqual(seen, ["a", "a"]);
      await f.close();
    });
  });
}
