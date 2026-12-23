import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keys } from "../../src/blob/keys.ts";

describe("keys", () => {
  it("builds the documented layout", () => {
    assert.equal(keys.scenario("refund-1"), "content/scenarios/refund-1.yaml");
    assert.equal(keys.promptMeta("support"), "content/prompts/support/prompt.yaml");
    assert.equal(keys.promptVersion("support", "v2"), "content/prompts/support/v2.md");
    assert.equal(keys.run("01abc"), "runs/01abc/run.json");
    assert.equal(keys.runCancelled("01abc"), "runs/01abc/cancelled.json");
    assert.equal(keys.conversation("01abc", "refund-1", 3), "runs/01abc/conversations/refund-1/3.json");
    assert.equal(keys.review("a-1", "b-2"), "reviews/a-1--b-2.json");
    assert.equal(keys.user("ab12"), "users/ab12.json");
    assert.equal(keys.session("ab12"), "sessions/ab12.json");
    assert.equal(keys.conversationsPrefix("01abc"), "runs/01abc/conversations/");
  });

  const bad = ["..", "%2e%2e", "/etc/passwd", "a\\b", "Upper", "", "a/b", ".", "-lead", "a.b", "a b"];
  for (const segment of bad) {
    it(`rejects segment ${JSON.stringify(segment)}`, () => {
      assert.throws(() => keys.run(segment));
      assert.throws(() => keys.session(segment));
      assert.throws(() => keys.conversation("run", segment, 0));
      assert.throws(() => keys.promptVersion("fam", segment));
    });
  }

  it("scenario ids and review key halves are slugs: no double or trailing dash, so `--` and `-<n>` split unambiguously", () => {
    for (const id of ["a--b", "a-", "-a"]) {
      assert.throws(() => keys.conversation("run", id, 0), id);
      assert.throws(() => keys.scenario(id), id);
      assert.throws(() => keys.review(id, "b-1"), id);
      assert.throws(() => keys.review("a-1", id), id);
    }
  });

  it("rejects invalid sample indexes", () => {
    for (const n of [-1, 1.5, Number.NaN]) assert.throws(() => keys.conversation("r", "s", n));
  });
});
