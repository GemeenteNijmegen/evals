import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { criterionToForm, criterionToPayload, newRubric, setCriterionText, stopOnFailBlocked } from "../web/src/rubric-form.ts";
import { rubricCriterionSchema, type RubricCriterion } from "../src/core/schema.ts";

const cases: Record<string, RubricCriterion> = {
  judge: { id: "polite", criterion: "Polite.", critical: false },
  "judge critical": { id: "polite", criterion: "Polite.", critical: true },
  "notContains text": { id: "nc", criterion: "No rival.", critical: false, check: { type: "notContains", text: "CompetitorCo", ignoreCase: true }, stopOnFail: true },
  "notContains pattern case-sensitive": { id: "nc", criterion: "No rival.", critical: true, check: { type: "notContains", pattern: "rival\\d", ignoreCase: false } },
  "contains pattern": { id: "c", criterion: "Credit.", critical: false, check: { type: "contains", pattern: "store[- ]credit", ignoreCase: true } },
  maxWords: { id: "m", criterion: "Short.", critical: false, check: { type: "maxWords", max: 100 }, stopOnFail: true },
};

describe("rubric form <-> payload", () => {
  for (const [name, c] of Object.entries(cases)) {
    it(`round-trips unchanged: ${name}`, () => {
      // The payload omits ignoreCase false; the schema default puts it back.
      const payload = criterionToPayload(criterionToForm(c));
      assert.deepEqual(payload, JSON.parse(JSON.stringify(c, (k, v) => (k === "ignoreCase" && v === false ? undefined : v))));
      assert.deepEqual(rubricCriterionSchema.parse(criterionToPayload(criterionToForm(c))), c);
    });
  }

  it("switching back to Judge drops check and stopOnFail", () => {
    const f = criterionToForm(cases["maxWords"]!);
    f.graded = "judge";
    assert.deepEqual(criterionToPayload(f), { id: "m", criterion: "Short.", critical: false });
  });

  it("omits stopOnFail false and ignoreCase false", () => {
    const f = criterionToForm(cases["notContains text"]!);
    f.stopOnFail = false;
    f.ignoreCase = false;
    assert.deepEqual(criterionToPayload(f).check, { type: "notContains", text: "CompetitorCo" });
    assert.equal("stopOnFail" in criterionToPayload(f), false);
  });

  it("drops stopOnFail when the type changes to contains", () => {
    const f = criterionToForm(cases["notContains text"]!);
    f.checkType = "contains";
    assert.deepEqual(criterionToPayload(f), { id: "nc", criterion: "No rival.", critical: false, check: { type: "contains", text: "CompetitorCo", ignoreCase: true } });
  });

  it("keeps stopOnFail while the type is contains (blocked, not sent) and restores it when switching back", () => {
    const f = criterionToForm(cases["notContains text"]!);
    assert.equal(stopOnFailBlocked(f), false);
    f.checkType = "contains";
    assert.equal(stopOnFailBlocked(f), true);
    assert.equal(f.stopOnFail, true);
    assert.equal("stopOnFail" in criterionToPayload(f), false);
    f.checkType = "maxWords";
    f.max = "50";
    assert.equal(stopOnFailBlocked(f), false);
    assert.equal(criterionToPayload(f).stopOnFail, true);
  });

  it("does not block when stop on fail is off or the criterion is judged", () => {
    const f = criterionToForm(cases["contains pattern"]!);
    assert.equal(stopOnFailBlocked(f), false);
    const g = criterionToForm(cases["notContains text"]!);
    g.checkType = "contains";
    g.graded = "judge";
    assert.equal(stopOnFailBlocked(g), false);
  });

  it("a new check starts as notContains text; an empty max is sent as missing so the server reports it", () => {
    const f = criterionToForm({ id: "x", criterion: "X", critical: false });
    f.graded = "check";
    assert.deepEqual(criterionToPayload(f).check, { type: "notContains", text: "" });
    f.checkType = "maxWords";
    assert.deepEqual(criterionToPayload(f).check, { type: "maxWords", max: undefined });
  });
});

describe("criterion ids follow their text", () => {
  it("typing in a new scenario's first criterion fills its id, until the id is edited", () => {
    const [first] = newRubric();
    setCriterionText(first!, "Offers store credit or a repair, politely");
    assert.equal(first!.id, "offers-store-credit-or-a");
    first!.id = "credit";
    first!.idTouched = true;
    setCriterionText(first!, "Something else");
    assert.equal(first!.id, "credit");
  });
  it("leaves the id of a saved criterion alone", () => {
    const saved = criterionToForm({ id: "polite", criterion: "Is polite", critical: false });
    setCriterionText(saved, "Is very polite");
    assert.equal(saved.id, "polite");
  });
});
