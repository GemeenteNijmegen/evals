import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { worstStatePerVersion, promptState } from "../src/core/prompt-state.ts";

describe("promptState", () => {
  it("is unchanged when the file still matches the snapshot, edited when it differs, missing when there is no file", () => {
    assert.equal(promptState("abc", "abc"), "unchanged");
    assert.equal(promptState("abc", "xyz"), "edited");
    assert.equal(promptState("abc", null), "missing");
  });
});

describe("worstStatePerVersion", () => {
  it("lists each family version once, in first-seen order, with the worst state", () => {
    const use = (family: string, version: string, state: "unchanged" | "edited" | "missing") => ({ family, version, state });
    assert.deepEqual(
      worstStatePerVersion([use("a", "v1", "unchanged"), use("b", "v2", "unchanged"), use("a", "v1", "edited"), use("b", "v2", "missing"), use("a", "v1", "unchanged")]),
      [use("a", "v1", "edited"), use("b", "v2", "missing")],
    );
  });
});
