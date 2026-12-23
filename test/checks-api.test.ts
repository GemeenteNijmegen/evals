import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const scenario = (rubric: Record<string, unknown>[]) => ({
  id: "checked",
  title: "Checked",
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello."], maxTurns: 1 },
  rubric,
});
const crit = (extra: Record<string, unknown>) => ({ id: "c1", criterion: "A criterion.", ...extra });

let t: TestApp;
afterEach(async () => {
  await t?.close();
});
const boot = async () => (t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." } }));
const save = (rubric: Record<string, unknown>[]) => t.api("POST", "/api/scenarios", scenario(rubric));

describe("check validation (field errors)", () => {
  it("accepts every check type and defaults ignoreCase to false", async () => {
    await boot();
    const res = await save([
      crit({ id: "a", check: { type: "notContains", text: "CompetitorCo", ignoreCase: true }, stopOnFail: true }),
      crit({ id: "b", check: { type: "maxWords", max: 100 } }),
      crit({ id: "c", check: { type: "contains", pattern: "store[- ]credit" } }),
    ]);
    assert.equal(res.status, 201);
    const got = (await t.api("GET", "/api/scenarios/checked")).body;
    assert.deepEqual(got.rubric[0].check, { type: "notContains", text: "CompetitorCo", ignoreCase: true });
    assert.equal(got.rubric[0].stopOnFail, true);
    assert.deepEqual(got.rubric[2].check, { type: "contains", pattern: "store[- ]credit", ignoreCase: false });
    assert.equal(got.rubric[1].stopOnFail, undefined);
  });

  it("writes check and stopOnFail to YAML only when set", async () => {
    await boot();
    await save([crit({ id: "a" }), crit({ id: "b", check: { type: "maxWords", max: 5 }, stopOnFail: false }), crit({ id: "c", check: { type: "notContains", text: "x" }, stopOnFail: true })]);
    const text = await readFile(path.join(t.scenariosDir, "checked.yaml"), "utf8");
    assert.doesNotMatch(text, /stopOnFail: false/);
    assert.doesNotMatch(text, /ignoreCase/);
    assert.match(text, /check:\n\s+type: maxWords\n\s+max: 5/);
    assert.match(text, /stopOnFail: true/);
    assert.equal((text.match(/check:/g) ?? []).length, 2);
  });

  const invalid: [string, Record<string, unknown>, string, string][] = [
    ["an invalid regex", crit({ check: { type: "contains", pattern: "(" } }), "rubric.0.check.pattern", "invalid_pattern"],
    ["a pattern that matches the empty string", crit({ check: { type: "notContains", pattern: "x*" } }), "rubric.0.check.pattern", "pattern_matches_empty"],
    ["a nested quantifier", crit({ check: { type: "contains", pattern: "(a+)+" } }), "rubric.0.check.pattern", "pattern_too_complex"],
    ["both text and pattern", crit({ check: { type: "contains", text: "a", pattern: "b" } }), "rubric.0.check", "check_text_or_pattern"],
    ["neither text nor pattern", crit({ check: { type: "notContains" } }), "rubric.0.check", "check_text_or_pattern"],
    ["max below 1", crit({ check: { type: "maxWords", max: 0 } }), "rubric.0.check.max", "too_small"],
    ["a fractional max", crit({ check: { type: "maxWords", max: 1.5 } }), "rubric.0.check.max", "invalid_type"],
    ["an unknown check type", crit({ check: { type: "nope" } }), "rubric.0.check.type", "invalid_value"],
    ["stopOnFail on contains", crit({ check: { type: "contains", text: "a" }, stopOnFail: true }), "rubric.0.stopOnFail", "stop_on_fail_needs_per_reply_check"],
    ["stopOnFail without a check", crit({ stopOnFail: true }), "rubric.0.stopOnFail", "stop_on_fail_needs_per_reply_check"],
  ];
  for (const [name, c, path, code] of invalid) {
    it(`rejects ${name} with code ${code} at ${path}`, async () => {
      await boot();
      const res = await save([c]);
      assert.equal(res.status, 422);
      assert.equal(res.body.errors[path]?.code, code, JSON.stringify(res.body.errors));
      assert.ok(res.body.errors[path].message);
    });
  }
});
