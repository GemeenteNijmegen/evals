import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCheck, type Check } from "../src/core/checks.ts";
import { checkSchema } from "../src/core/schema.ts";

const turns = (...t: string[]) => t.map((content, i) => ({ role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant", content }));

describe("notContains", () => {
  const cases: { name: string; check: Check; turns: ReturnType<typeof turns>; pass: boolean; detail: object }[] = [
    { name: "literal absent", check: { type: "notContains", text: "Acme", ignoreCase: false }, turns: turns("hi", "hello there"), pass: true, detail: {} },
    { name: "literal present", check: { type: "notContains", text: "Acme", ignoreCase: false }, turns: turns("hi", "hello", "x", "from Acme!"), pass: false, detail: { replyIndex: 1, match: "Acme" } },
    { name: "case-sensitive by default", check: { type: "notContains", text: "acme", ignoreCase: false }, turns: turns("hi", "ACME"), pass: true, detail: {} },
    { name: "ignore case reports the matched text", check: { type: "notContains", text: "acme", ignoreCase: true }, turns: turns("hi", "ACME"), pass: false, detail: { replyIndex: 0, match: "ACME" } },
    { name: "literal text is not a regex", check: { type: "notContains", text: "a.c", ignoreCase: false }, turns: turns("hi", "abc"), pass: true, detail: {} },
    { name: "regex", check: { type: "notContains", pattern: "store[- ]credit", ignoreCase: false }, turns: turns("hi", "we offer store credit"), pass: false, detail: { replyIndex: 0, match: "store credit" } },
    { name: "regex ignore case", check: { type: "notContains", pattern: "^sorry", ignoreCase: true }, turns: turns("hi", "Sorry about that"), pass: false, detail: { replyIndex: 0, match: "Sorry" } },
    { name: "user turns are never checked", check: { type: "notContains", text: "Acme", ignoreCase: false }, turns: turns("Acme?", "no idea"), pass: true, detail: {} },
    { name: "no replies passes", check: { type: "notContains", text: "x", ignoreCase: false }, turns: [], pass: true, detail: {} },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const r = runCheck(c.check, c.turns);
      assert.equal(r.pass, c.pass);
      assert.deepEqual(r.detail, { type: "notContains", ...c.detail });
    });
  }
});

describe("maxWords", () => {
  const check: Check = { type: "maxWords", max: 3 };
  it("passes at the limit, reporting the longest reply", () => {
    assert.deepEqual(runCheck(check, turns("q", "one two three", "q", "one")), { pass: true, detail: { type: "maxWords", replyIndex: 0, words: 3 } });
  });
  it("fails on the first reply over the limit", () => {
    assert.deepEqual(runCheck(check, turns("q", "one", "q", "a b c d", "q", "a b c d e")), { pass: false, detail: { type: "maxWords", replyIndex: 1, words: 4 } });
  });
  it("splits on any whitespace and ignores leading and trailing whitespace", () => {
    assert.equal(runCheck(check, turns("q", "  a\n\nb\tc  d ")).pass, false);
    assert.equal(runCheck(check, turns("q", "  a\n\nb\tc  ")).pass, true);
  });
  it("an empty reply has zero words", () => {
    assert.deepEqual(runCheck(check, turns("q", "")), { pass: true, detail: { type: "maxWords", replyIndex: 0, words: 0 } });
  });
  it("ignores user turns", () => {
    assert.equal(runCheck(check, turns("a very long user message with many words", "ok")).pass, true);
  });
  it("no replies passes without detail beyond the type", () => {
    assert.deepEqual(runCheck(check, []), { pass: true, detail: { type: "maxWords" } });
  });
});

describe("contains", () => {
  it("passes when any assistant reply matches, reporting the first match", () => {
    const r = runCheck({ type: "contains", pattern: "store[- ]credit", ignoreCase: true }, turns("q", "hmm", "q", "Store-Credit is possible", "q", "store credit"));
    assert.deepEqual(r, { pass: true, detail: { type: "contains", replyIndex: 1, match: "Store-Credit" } });
  });
  it("fails when no assistant reply matches, even if a user turn does", () => {
    assert.deepEqual(runCheck({ type: "contains", text: "refund", ignoreCase: false }, turns("refund?", "no")), { pass: false, detail: { type: "contains" } });
  });
  it("fails with no replies", () => {
    assert.equal(runCheck({ type: "contains", text: "x", ignoreCase: false }, []).pass, false);
  });
  it("is deterministic", () => {
    const check: Check = { type: "contains", pattern: "a+", ignoreCase: false };
    const t = turns("q", "baaa");
    assert.deepEqual(runCheck(check, t), runCheck(check, t));
  });
});

describe("zero-length matches", () => {
  it("are ignored, so a pattern that only matches empty never counts as present", () => {
    assert.equal(runCheck({ type: "notContains", pattern: "x*", ignoreCase: false }, turns("q", "hello")).pass, true);
    assert.equal(runCheck({ type: "contains", pattern: "x*", ignoreCase: false }, turns("q", "hello")).pass, false);
  });
  it("skip over empty matches to a later real match", () => {
    const r = runCheck({ type: "notContains", pattern: "x*", ignoreCase: false }, turns("q", "hello xx"));
    assert.deepEqual(r, { pass: false, detail: { type: "notContains", replyIndex: 0, match: "xx" } });
  });
});

describe("pattern validation in the schema", () => {
  const parse = (pattern: string, ignoreCase = false) => checkSchema.safeParse({ type: "notContains", pattern, ignoreCase });
  const code = (pattern: string, ignoreCase = false) => {
    const r = parse(pattern, ignoreCase);
    return r.success ? null : (r.error.issues[0] as { params?: { code?: string } }).params?.code;
  };

  for (const p of ["store[- ]credit", "(refund|money back)", "\\d{4}", "^sorry\\b", "colou?r", "(ab)?c", "(\\d{4})-(\\d{2})", "[+*]+", "\\(a+\\)+", "a+b*", "\\w+@\\w+\\.com"]) {
    it(`accepts ${p}`, () => assert.equal(code(p), null));
  }
  for (const p of ["", "x*", "(a|)", "^", "a?"].filter((p) => p !== "")) {
    it(`rejects ${p} as matching the empty string`, () => assert.equal(code(p), "pattern_matches_empty"));
  }
  it("uses the effective flags for the empty test", () => assert.equal(code("(?:)", true), "pattern_matches_empty"));
  for (const p of ["(a+)+", "(\\w+\\s?)*", "(x*){2,}", "(a|b+)*", "((a+)b)+", "(a{2,})+", "(?:a+)*"]) {
    it(`rejects ${p} as too complex`, () => assert.equal(code(p), "pattern_too_complex"));
  }
  it("rejects a pattern longer than 200 characters", () => {
    assert.equal(code("a".repeat(200)), null);
    assert.equal(code("a".repeat(201)), "pattern_too_complex");
  });
});
