import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { storeFromUrl } from "../../src/blob/from-url.ts";
import { prepareStore } from "../../src/blob/prepare.ts";

describe("prepareStore", () => {
  it("seeds an empty store from the example content, once", async () => {
    const store = storeFromUrl(`file://${await mkdtemp(join(tmpdir(), "prep-"))}/s`);
    await prepareStore(store);
    const keys = (await store.list("content/")).map((k) => k.key);
    assert.ok(keys.includes("content/scenarios/refund-outside-policy.yaml"), keys.join());
    assert.ok(keys.includes("content/prompts/support-assistant/prompt.yaml"));
    await store.put("content/scenarios/refund-outside-policy.yaml", "edited");
    await prepareStore(store);
    assert.equal((await store.get("content/scenarios/refund-outside-policy.yaml"))!.body, "edited");
  });

  it("does not seed a store that already has content", async () => {
    const store = storeFromUrl(`file://${await mkdtemp(join(tmpdir(), "prep-"))}/s`);
    await store.put("content/scenarios/mine.yaml", "x");
    await prepareStore(store);
    assert.deepEqual((await store.list("content/")).map((k) => k.key), ["content/scenarios/mine.yaml"]);
  });

  it("refuses a store without create-only writes", async () => {
    const store = storeFromUrl(`file://${await mkdtemp(join(tmpdir(), "prep-"))}/s`);
    const overwriting = Object.assign(Object.create(store), { putIfAbsent: async (k: string, b: string) => (await store.put(k, b), true) });
    await assert.rejects(() => prepareStore(overwriting), /create-only/);
  });
});
