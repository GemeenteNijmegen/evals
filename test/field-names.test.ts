import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runFieldName, scenarioFieldName } from "../web/src/field-names.ts";
import { setLocale } from "../web/src/i18n/locale.ts";

describe("validation errors name fields by their label", () => {
  it("scenario paths, with or without the Try it `scenario.` prefix", () => {
    assert.equal(scenarioFieldName("rubric.2.check.pattern"), "Criterion 3, text or pattern");
    assert.equal(scenarioFieldName("scenario.rubric.0.criterion"), "Criterion 1");
    assert.equal(scenarioFieldName("rubric.1.id"), "Criterion 2 id");
    assert.equal(scenarioFieldName("rubric.0.check.max"), "Criterion 1, max words per reply");
    assert.equal(scenarioFieldName("user.opening.1"), "Opening turn 2");
    assert.equal(scenarioFieldName("user.maxTurns"), "Max user turns");
    assert.equal(scenarioFieldName("title"), "Title");
    assert.equal(scenarioFieldName(""), "Scenario");
    assert.equal(scenarioFieldName("model"), "Model");
    assert.equal(scenarioFieldName("something.else"), "something.else");
  });
  it("New run paths", () => {
    assert.equal(runFieldName("samplesPerScenario"), "Samples per scenario");
    assert.equal(runFieldName("model"), "Model under test");
    assert.equal(runFieldName("unknown"), "unknown");
  });
  it("follows the active language", () => {
    try {
      setLocale("nl");
      assert.match(scenarioFieldName("rubric.2.check.pattern"), /^Criterium 3, /);
    } finally {
      setLocale("en");
    }
  });
});
