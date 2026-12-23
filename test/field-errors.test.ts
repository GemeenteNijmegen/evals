import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fieldErrorsFromZod } from "../src/core/field-errors.ts";
import { promptManifestSchema, scenarioSchema } from "../src/core/schema.ts";

const valid = () => ({
  id: "s1",
  title: "T",
  category: "c",
  systemPrompt: "sp",
  user: { persona: "p", goal: "g", opening: ["a"], maxTurns: 3 },
  rubric: [{ id: "r1", criterion: "x" }],
});

const errorsOf = (input: unknown) => {
  const r = scenarioSchema.safeParse(input);
  assert.ok(!r.success);
  return fieldErrorsFromZod(r.error.issues, input);
};

describe("zod issues become coded field errors", () => {
  it("maps custom issues to specific codes with params", () => {
    const s = valid();
    s.user.opening = ["a", "b", "c", "d"];
    s.rubric = [{ id: "r1", criterion: "x" }, { id: "r1", criterion: "y" }];
    const e = errorsOf(s);
    assert.equal(e["user.opening"]!.code, "too_many_opening_turns");
    assert.deepEqual(e["user.opening"]!.params, { max: 3 });
    assert.equal(e["rubric.1.id"]!.code, "duplicate_criterion_id");
    assert.deepEqual(e["rubric.1.id"]!.params, { id: "r1" });
    assert.match(e["rubric.1.id"]!.message, /duplicate criterion id "r1"/);
  });

  it("maps duplicate version ids in a manifest", () => {
    const input = { title: "T", category: "c", current: "v1", versions: [{ id: "v1" }, { id: "v1" }] };
    const r = promptManifestSchema.safeParse(input);
    assert.ok(!r.success);
    const e = fieldErrorsFromZod(r.error.issues, input);
    assert.equal(e["versions.1.id"]!.code, "duplicate_version_id");
    assert.deepEqual(e["versions.1.id"]!.params, { id: "v1" });
  });

  it("maps a slug mismatch to invalid_slug", () => {
    const s = { ...valid(), category: "Not A Slug" };
    assert.equal(errorsOf(s).category!.code, "invalid_slug");
  });

  it("maps missing values to required, empty text to required, and wrong types to invalid_type", () => {
    const { title: _t, ...noTitle } = valid();
    assert.equal(errorsOf(noTitle).title!.code, "required");
    assert.equal(errorsOf({ ...valid(), title: "  " }).title!.code, "required");
    const e = errorsOf({ ...valid(), title: 5 });
    assert.equal(e.title!.code, "invalid_type");
    assert.deepEqual(e.title!.params, { expected: "string" });
  });

  it("maps size limits to too_small with min and origin", () => {
    const s = valid();
    s.user.maxTurns = 0;
    s.rubric = [];
    const e = errorsOf(s);
    assert.equal(e["user.maxTurns"]!.code, "too_small");
    assert.deepEqual(e["user.maxTurns"]!.params, { min: 1, origin: "number" });
    assert.equal(e.rubric!.code, "too_small");
    assert.deepEqual(e.rubric!.params, { min: 1, origin: "array" });
  });

  it("maps upper limits to too_big with max", () => {
    const input = { title: "T", category: "c", current: "v1" };
    const r = promptManifestSchema.safeParse(input);
    assert.ok(r.success);
    const issue = { code: "too_big", path: ["n"], maximum: 5, origin: "number", message: "too big" } as never;
    const e = fieldErrorsFromZod([issue], { n: 9 });
    assert.equal(e.n!.code, "too_big");
    assert.deepEqual(e.n!.params, { max: 5, origin: "number" });
  });

  it("maps unknown keys to invalid_value, and keeps the first error per path", () => {
    const e = errorsOf({ ...valid(), extra: 1 });
    assert.equal(e[""]!.code, "invalid_value");
    const s = valid();
    s.user.maxTurns = 1.5;
    assert.ok(errorsOf(s)["user.maxTurns"]);
  });
});
