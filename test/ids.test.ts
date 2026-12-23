import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keys } from "../src/blob/keys.ts";
import { conversationKey, newRunId, parseConversationKey } from "../src/core/ids.ts";

describe("run ids", () => {
  it("are 26-character lowercase ULIDs that are valid store key segments", () => {
    const id = newRunId();
    assert.match(id, /^[0-9a-hjkmnp-tv-z]{26}$/);
    assert.doesNotThrow(() => keys.run(id));
  });

  it("sort by creation time, also within one millisecond", () => {
    const ids = Array.from({ length: 50 }, () => newRunId());
    assert.deepEqual([...ids].sort(), ids);
    assert.ok(newRunId(1_000) < newRunId(2_000));
  });

  it("encode the time: a fixed timestamp gives the known ULID prefix", () => {
    // 2020-01-01T00:00:00.000Z = 1577836800000 ms; its ULID time part (Crockford base32) is 01DXF6DT00.
    assert.equal(newRunId(1_577_836_800_000).slice(0, 10), "01dxf6dt00");
  });
});

describe("conversation keys", () => {
  const runId = "01ez3ndw00abcdefghjkmnpqrs";
  it("round-trip, also for scenario ids with dashes and digits", () => {
    for (const scenarioId of ["a", "refund-flow", "q-2-3"]) {
      const key = conversationKey({ runId, scenarioId, sampleIndex: 12 });
      assert.deepEqual(parseConversationKey(key), { runId, scenarioId, sampleIndex: 12 });
      assert.doesNotThrow(() => keys.review(key, key));
    }
  });

  it("reject scenario ids a key could not carry unambiguously (double or trailing dash)", () => {
    for (const bad of [`${runId}-a--b-1`, `${runId}-a--1`, `${runId}-a--b--c-0`]) assert.equal(parseConversationKey(bad), null, bad);
    assert.throws(() => keys.conversation(runId, "a--b", 1));
    assert.throws(() => keys.review(`${runId}-a--b-1`, `${runId}-a-1`));
  });

  it("reject anything that is not a key", () => {
    for (const bad of ["", "42", "abc-def-1", `${runId}-x`, `${runId}-X-1`, `${runId}--1`, 7, undefined]) assert.equal(parseConversationKey(bad), null, String(bad));
  });
});
