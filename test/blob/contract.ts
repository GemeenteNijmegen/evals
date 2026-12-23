import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BlobStore } from "../../src/blob/store.ts";

/** Behaviour every BlobStore backend must show. `make` returns a fresh, empty store. */
export function blobStoreContract(name: string, make: () => Promise<BlobStore>): void {
  describe(`BlobStore contract: ${name}`, () => {
    it("get returns nothing for a missing key", async () => {
      const s = await make();
      assert.equal(await s.get("runs/a/run.json"), undefined);
    });

    it("putIfAbsent writes once and refuses a second write", async () => {
      const s = await make();
      assert.equal(await s.putIfAbsent("runs/a/run.json", "one"), true);
      assert.equal(await s.putIfAbsent("runs/a/run.json", "two"), false);
      assert.equal((await s.get("runs/a/run.json"))?.body, "one");
    });

    it("concurrent putIfAbsent has exactly one winner", async () => {
      const s = await make();
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => s.putIfAbsent("reviews/x.json", `v${i}`)));
      assert.equal(results.filter(Boolean).length, 1);
    });

    it("putIfMatch overwrites with the current ETag and refuses a stale one", async () => {
      const s = await make();
      await s.putIfAbsent("content/scenarios/a.yaml", "v1");
      const first = (await s.get("content/scenarios/a.yaml"))!;
      assert.equal(await s.putIfMatch("content/scenarios/a.yaml", "v2", first.etag), true);
      assert.equal(await s.putIfMatch("content/scenarios/a.yaml", "v3", first.etag), false);
      const now = (await s.get("content/scenarios/a.yaml"))!;
      assert.equal(now.body, "v2");
      assert.notEqual(now.etag, first.etag);
    });

    it("putIfMatch on a missing key is refused", async () => {
      const s = await make();
      assert.equal(await s.putIfMatch("content/scenarios/none.yaml", "x", "whatever"), false);
    });

    it("put overwrites unconditionally", async () => {
      const s = await make();
      await s.put("sessions/a.json", "1");
      await s.put("sessions/a.json", "2");
      assert.equal((await s.get("sessions/a.json"))?.body, "2");
    });

    it("list returns keys with ETags under a prefix only", async () => {
      const s = await make();
      await s.put("runs/a/conversations/s/0.json", "a");
      await s.put("runs/a/conversations/s/1.json", "b");
      await s.put("runs/a/run.json", "r");
      await s.put("sessions/x.json", "s");
      const listed = await s.list("runs/a/conversations/");
      assert.deepEqual(listed.map((e) => e.key).sort(), ["runs/a/conversations/s/0.json", "runs/a/conversations/s/1.json"]);
      for (const e of listed) assert.equal(e.etag, (await s.get(e.key))?.etag);
      assert.deepEqual(await s.list("nothing/"), []);
    });

    it("list with an empty prefix returns every key", async () => {
      const s = await make();
      assert.deepEqual(await s.list(""), []);
      await s.put("runs/a/run.json", "r");
      await s.put("sessions/x.json", "s");
      assert.deepEqual((await s.list("")).map((e) => e.key).sort(), ["runs/a/run.json", "sessions/x.json"]);
    });

    it("delete then get returns nothing, and deleting a missing key is fine", async () => {
      const s = await make();
      await s.put("sessions/a.json", "1");
      await s.delete("sessions/a.json");
      assert.equal(await s.get("sessions/a.json"), undefined);
      await s.delete("sessions/a.json");
      assert.equal(await s.putIfAbsent("sessions/a.json", "again"), true);
    });
  });
}
