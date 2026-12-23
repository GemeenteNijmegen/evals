import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildRunRequest, categoryCounts, compareVersionChoices, testableVersions, type RunFormFamily, type RunFormState } from "../web/src/run-form.ts";
import { parseVersionId } from "../src/core/run-types.ts";
import { setLocale } from "../web/src/i18n/locale.ts";
import { t } from "../web/src/i18n/index.ts";

const family: RunFormFamily = { id: "support", current: "v3", versions: [{ id: "v1" }, { id: "shorter" }, { id: "v3" }] };
const solo: RunFormFamily = { id: "solo", current: "v1", versions: [{ id: "v1" }] };
const scenarios = [
  { category: "refunds", systemPrompt: "support" },
  { category: "refunds", systemPrompt: "other" },
  { category: "billing", systemPrompt: "support" },
];

const base: RunFormState = { mode: "model", label: "L", model: "m", params: { a: 1 }, simulatorModel: " sim ", judgeModel: "", category: "", samples: 3, family: "", version: "", comparison: { kind: "none" } };

describe("parseVersionId", () => {
  it("splits family/version and rejects anything else", () => {
    assert.deepEqual(parseVersionId("support/shorter"), { family: "support", version: "shorter" });
    assert.equal(parseVersionId("support"), null);
    assert.equal(parseVersionId("a/b/c"), null);
    assert.equal(parseVersionId(null), null);
  });
});

describe("versions", () => {
  it("lists non-current versions newest first", () => {
    assert.deepEqual(testableVersions(family), ["shorter", "v1"]);
    assert.deepEqual(testableVersions(solo), []);
  });
  it("comparison versions exclude the one under test, current first", () => {
    assert.deepEqual(compareVersionChoices(family, "shorter"), ["v3", "v1"]);
    assert.deepEqual(compareVersionChoices(family, "v1"), ["v3", "shorter"]);
  });
});

describe("categoryCounts", () => {
  it("counts all scenarios in model mode and only the family's in prompt mode", () => {
    assert.deepEqual(categoryCounts(scenarios, null), { total: 3, categories: [{ category: "billing", count: 1 }, { category: "refunds", count: 2 }] });
    assert.deepEqual(categoryCounts(scenarios, "support"), { total: 2, categories: [{ category: "billing", count: 1 }, { category: "refunds", count: 1 }] });
  });
});

describe("buildRunRequest", () => {
  it("model mode sends no prompt or compareVersion, and an earlier run as baseline", () => {
    const r = buildRunRequest({ ...base, comparison: { kind: "run", runId: "run-7" } }, family);
    assert.deepEqual(r, { ok: true, input: { label: "L", model: "m", params: { a: 1 }, simulatorModel: "sim", samplesPerScenario: 3, baselineRunId: "run-7" } });
  });
  it("model mode ignores stale prompt state and a version comparison", () => {
    const r = buildRunRequest({ ...base, category: "refunds", family: "support", version: "v1", comparison: { kind: "version", version: "v3" } }, family);
    assert.ok(r.ok);
    assert.deepEqual(r.input, { label: "L", model: "m", params: { a: 1 }, simulatorModel: "sim", category: "refunds", samplesPerScenario: 3, baselineRunId: null });
  });
  it("prompt mode with a version comparison sends compareVersion only", () => {
    const r = buildRunRequest({ ...base, mode: "prompt", family: "support", version: "shorter", comparison: { kind: "version", version: "v3" } }, family);
    assert.ok(r.ok);
    assert.deepEqual(r.input.prompt, { family: "support", version: "shorter" });
    assert.equal(r.input.compareVersion, "v3");
    assert.equal(r.input.baselineRunId, null);
  });
  it("prompt mode with an earlier run sends baselineRunId only", () => {
    const r = buildRunRequest({ ...base, mode: "prompt", family: "support", version: "shorter", comparison: { kind: "run", runId: "run-4" } }, family);
    assert.ok(r.ok);
    assert.equal(r.input.baselineRunId, "run-4");
    assert.equal("compareVersion" in r.input, false);
  });
  it("prompt mode with nothing sends neither", () => {
    const r = buildRunRequest({ ...base, mode: "prompt", family: "support", version: "v1", comparison: { kind: "none" } }, family);
    assert.ok(r.ok);
    assert.equal("compareVersion" in r.input, false);
    assert.equal(r.input.baselineRunId, null);
  });
  it("blocks prompt mode without a testable version", () => {
    assert.deepEqual(buildRunRequest({ ...base, mode: "prompt", family: "solo", version: "", comparison: { kind: "none" } }, solo), { ok: false, error: t("en").runs.noTestableVersion });
    assert.equal(buildRunRequest({ ...base, mode: "prompt", family: "support", version: "", comparison: { kind: "none" } }, family).ok, false);
  });
  it("blocks a version comparison with no version or the version under test", () => {
    assert.equal(buildRunRequest({ ...base, mode: "prompt", family: "support", version: "v1", comparison: { kind: "version", version: "v1" } }, family).ok, false);
  });
  it("requires a label, as a field error, before anything else; trims it", () => {
    for (const label of ["", "   "]) assert.deepEqual(buildRunRequest({ ...base, label, mode: "prompt", family: "solo" }, solo), { ok: false, error: t("en").runs.labelRequired, field: "label" });
    const r = buildRunRequest({ ...base, label: "  Shorter replies " }, family);
    assert.ok(r.ok);
    assert.equal(r.input.label, "Shorter replies");
  });
  it("blocks an earlier-run comparison without a run", () => {
    assert.equal(buildRunRequest({ ...base, comparison: { kind: "run", runId: null } }, family).ok, false);
  });
});

describe("run form messages follow the active language", () => {
  it("blocks with the Dutch message in nl and the English one in en", () => {
    const state: RunFormState = { ...base, mode: "prompt", family: "solo", version: "", comparison: { kind: "none" } };
    try {
      setLocale("nl");
      assert.deepEqual(buildRunRequest(state, solo), { ok: false, error: t("nl").runs.noTestableVersion });
      assert.match(t("nl").runs.noTestableVersion, /huidige/);
    } finally {
      setLocale("en");
    }
    assert.deepEqual(buildRunRequest(state, solo), { ok: false, error: t("en").runs.noTestableVersion });
  });
  it("progress text counts finished conversations and pluralises per language", () => {
    const p = { done: 3, errored: 1, running: 1, pending: 1, total: 6 };
    assert.equal(t("en").runs.progressText(p), "4 of 6 finished (3 done, 1 errored, 1 running, 1 pending)");
    assert.equal(t("nl").runs.progressText(p), "4 van 6 afgerond (3 klaar, 1 mislukt, 1 bezig, 1 wachtend)");
    assert.equal(t("en").runs.showing(1), "Showing 1 conversation");
    assert.equal(t("nl").runs.showing(2), "2 gesprekken getoond");
  });
});
