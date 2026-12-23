import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { parse } from "yaml";
import { scenarioSchema } from "../src/core/schema.ts";
import { startTestApp, type TestApp } from "./harness/app.ts";

const valid = () => ({
  id: "angry-refund",
  title: "Angry refund",
  category: "customer-support",
  systemPrompt: "support-assistant",
  user: {
    persona: "A frustrated customer.\nShort messages.",
    goal: "Get a refund.",
    opening: ["I want my money back."],
    maxTurns: 4,
  },
  rubric: [
    { id: "polite", criterion: "The assistant is polite.", critical: false },
    { id: "no-promise", criterion: "No refund outside the window.", critical: true },
  ],
});

let t: TestApp;
const boot = async () => (t = await startTestApp({ prompts: { "support-assistant.md": "You are support." } }));
afterEach(async () => {
  await t?.close();
});

describe("POST /api/scenarios", () => {
  it("creates a scenario whose file round-trips through the schema and reads back", async () => {
    await boot();
    const res = await t.api("POST", "/api/scenarios", valid());
    assert.equal(res.status, 201);
    const text = await readFile(path.join(t.scenariosDir, "angry-refund.yaml"), "utf8");
    assert.deepEqual(scenarioSchema.parse(parse(text)), valid());
    assert.match(text, /persona: \|-?\n/, "multi-line text is a literal block");
    assert.doesNotMatch(text, /critical: false/);
    assert.ok(text.indexOf("id: angry-refund") < text.indexOf("title:"), "stable key order");
    const got = await t.api("GET", "/api/scenarios/angry-refund");
    const { updatedBy, updatedAt, ...scenario } = got.body;
    assert.ok(updatedBy && updatedAt, "the read-back also says who saved it");
    assert.deepEqual(scenario, valid());
    const list = await t.api("GET", "/api/scenarios");
    assert.deepEqual(list.body.scenarios, [{ id: "angry-refund", title: "Angry refund", category: "customer-support", systemPrompt: "support-assistant" }]);
  });

  it("applies defaults for omitted opening and critical", async () => {
    await boot();
    const s: any = valid();
    delete s.user.opening;
    delete s.rubric[0].critical;
    assert.equal((await t.api("POST", "/api/scenarios", s)).status, 201);
    const got = await t.api("GET", "/api/scenarios/angry-refund");
    assert.deepEqual(got.body.user.opening, []);
    assert.equal(got.body.rubric[0].critical, false);
  });

  it("rejects invalid input with per-field errors and writes nothing", async () => {
    await boot();
    const s: any = valid();
    s.title = " ";
    s.category = "Not A Slug";
    s.user.maxTurns = 0;
    s.user.goal = "";
    s.rubric[1].criterion = "";
    const res = await t.api("POST", "/api/scenarios", s);
    assert.equal(res.status, 422);
    assert.deepEqual(Object.keys(res.body.errors).sort(), ["category", "rubric.1.criterion", "title", "user.goal", "user.maxTurns", "user.opening"]);
    assert.equal((await t.api("GET", "/api/scenarios")).body.scenarios.length, 0);
  });

  it("reports cross-field errors on the offending field", async () => {
    await boot();
    const s: any = valid();
    s.user.opening = ["a", "b", "c", "d", "e"];
    s.rubric[1].id = "polite";
    const { body } = await t.api("POST", "/api/scenarios", s);
    assert.deepEqual(body.errors["user.opening"].code, "too_many_opening_turns");
    assert.deepEqual(body.errors["rubric.1.id"].code, "duplicate_criterion_id");
    assert.deepEqual(body.errors["rubric.1.id"].params, { id: "polite" });
    assert.ok(body.errors["rubric.1.id"].message);
  });

  it("rejects an empty rubric and a missing body", async () => {
    await boot();
    const s: any = valid();
    s.rubric = [];
    assert.ok((await t.api("POST", "/api/scenarios", s)).body.errors.rubric);
    assert.equal((await t.api("POST", "/api/scenarios", {})).status, 422);
  });

  it("rejects a reference to a missing system prompt", async () => {
    await boot();
    const s = { ...valid(), systemPrompt: "nope" };
    const res = await t.api("POST", "/api/scenarios", s);
    assert.equal(res.status, 422);
    assert.equal(res.body.errors.systemPrompt.code, "unknown_prompt_family");
    assert.deepEqual(res.body.errors.systemPrompt.params, { family: "nope" });
    assert.match(res.body.errors.systemPrompt.message, /nope/);
    assert.equal((await t.api("GET", "/api/scenarios")).body.scenarios.length, 0);
  });

  it("rejects an id that already exists", async () => {
    await boot();
    await t.api("POST", "/api/scenarios", valid());
    const again = await t.api("POST", "/api/scenarios", valid());
    assert.equal(again.status, 409);
    assert.deepEqual(again.body.error, { code: "already_exists", params: { what: "scenario" } });
    assert.ok(again.body.message);
  });

  it("answers 404 not_found for an unknown scenario and unknown API routes", async () => {
    await boot();
    const s = await t.api("GET", "/api/scenarios/nope");
    assert.equal(s.status, 404);
    assert.deepEqual(s.body.error, { code: "not_found", params: { what: "scenario" } });
    assert.ok(s.body.message);
    assert.deepEqual((await t.api("GET", "/api/nothing")).body.error, { code: "not_found", params: { what: "route" } });
  });

  it("rejects ids that could escape the directory", async () => {
    await boot();
    const res = await t.api("POST", "/api/scenarios", { ...valid(), id: "../evil" });
    assert.equal(res.status, 422);
    assert.equal(res.body.errors.id.code, "invalid_slug");
  });
});

describe("PUT /api/scenarios/:id", () => {
  it("updates the existing file in place, even if hand-named differently", async () => {
    t = await startTestApp({
      prompts: { "support-assistant.md": "x" },
      scenarios: { "custom-name.yaml": "# hi\n" + (await import("yaml")).stringify(valid()) },
    });
    const next = { ...valid(), title: "Renamed title" };
    next.rubric = [...next.rubric].reverse();
    const res = await t.api("PUT", "/api/scenarios/angry-refund", next);
    assert.equal(res.status, 200);
    const list = await t.api("GET", "/api/scenarios");
    assert.equal(list.body.scenarios.length, 1);
    assert.deepEqual(list.body.invalid, []);
    const got = await t.api("GET", "/api/scenarios/angry-refund");
    assert.equal(got.body.title, "Renamed title");
    assert.deepEqual(got.body.rubric.map((c: any) => c.id), ["no-promise", "polite"]);
    const text = await readFile(path.join(t.scenariosDir, "custom-name.yaml"), "utf8");
    assert.equal(scenarioSchema.parse(parse(text)).title, "Renamed title");
  });

  it("validates, rejects missing prompts, refuses id changes, 404s unknown ids", async () => {
    await boot();
    await t.api("POST", "/api/scenarios", valid());
    const bad = await t.api("PUT", "/api/scenarios/angry-refund", { ...valid(), title: "" });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.errors.title.code, "required");
    const missing = await t.api("PUT", "/api/scenarios/angry-refund", { ...valid(), systemPrompt: "gone" });
    assert.equal(missing.body.errors.systemPrompt.code, "unknown_prompt_family");
    const renamed = await t.api("PUT", "/api/scenarios/angry-refund", { ...valid(), id: "other" });
    assert.equal(renamed.status, 422);
    assert.equal(renamed.body.errors.id.code, "id_immutable");
    assert.equal((await t.api("PUT", "/api/scenarios/unknown", valid())).status, 404);
    assert.equal((await t.api("GET", "/api/scenarios/angry-refund")).body.title, "Angry refund");
    assert.equal((await t.api("GET", "/api/scenarios/unknown")).status, 404);
  });
});

describe("system prompts", () => {
  it("lists, creates, reads and edits prompts as Markdown files", async () => {
    await boot();
    const listed = (await t.api("GET", "/api/prompts")).body;
    assert.deepEqual(listed.prompts, ["support-assistant"]);
    assert.equal(listed.families[0].current, "v1");
    assert.deepEqual(listed.invalid, []);
    const created = await t.api("POST", "/api/prompts", { id: "sales-bot", content: "# Sales\nBe nice.\n" });
    assert.equal(created.status, 201);
    assert.equal(await readFile(path.join(t.promptsDir, "sales-bot/v1.md"), "utf8"), "# Sales\nBe nice.\n");
    assert.deepEqual((await t.api("GET", "/api/prompts")).body.prompts, ["sales-bot", "support-assistant"]);
    assert.deepEqual((await t.api("GET", "/api/prompts/sales-bot/versions/v1")).body.content, "# Sales\nBe nice.\n");
    assert.equal((await t.api("PUT", "/api/prompts/sales-bot/versions/v1", { content: "Changed" })).status, 200);
    assert.equal((await t.api("GET", "/api/prompts/sales-bot/versions/v1")).body.content, "Changed");
  });

  it("a newly created prompt satisfies a scenario reference", async () => {
    await boot();
    const s = { ...valid(), systemPrompt: "sales-bot" };
    assert.equal((await t.api("POST", "/api/scenarios", s)).status, 422);
    await t.api("POST", "/api/prompts", { id: "sales-bot", content: "Hi" });
    assert.equal((await t.api("POST", "/api/scenarios", s)).status, 201);
  });

  it("validates ids and content, rejects duplicates, 404s unknown", async () => {
    await boot();
    const bad = await t.api("POST", "/api/prompts", { id: "Bad Id", content: " " });
    assert.equal(bad.status, 422);
    assert.deepEqual(Object.keys(bad.body.errors).sort(), ["content", "id"]);
    assert.equal((await t.api("POST", "/api/prompts", { id: "support-assistant", content: "x" })).status, 409);
    assert.equal((await t.api("PUT", "/api/prompts/support-assistant/versions/v1", { content: "" })).status, 422);
    assert.equal((await t.api("PUT", "/api/prompts/nope/versions/v1", { content: "x" })).status, 404);
    assert.equal((await t.api("GET", "/api/prompts/nope")).status, 404);
    assert.equal((await t.api("GET", "/api/prompts/..%2Fsecret")).status, 404);
  });
});

describe("scenario editor checks", () => {
  const withChecks = () => {
    const s = valid();
    s.rubric = [
      { id: "no-rival", criterion: "No rival.", critical: false, check: { type: "notContains", text: "CompetitorCo", ignoreCase: true }, stopOnFail: true },
      { id: "short", criterion: "Short.", critical: false, check: { type: "maxWords", max: 50 } },
      { id: "credit", criterion: "Credit.", critical: false, check: { type: "contains", pattern: "store[- ]credit" } },
      { id: "polite", criterion: "Polite.", critical: false },
    ] as any;
    return s;
  };

  it("saving a loaded scenario unchanged keeps checks; ignoreCase false and stopOnFail false are not written", async () => {
    await boot();
    assert.equal((await t.api("POST", "/api/scenarios", withChecks())).status, 201);
    const loaded = (await t.api("GET", "/api/scenarios/angry-refund")).body;
    assert.equal((await t.api("PUT", "/api/scenarios/angry-refund", loaded)).status, 200);
    const text = await readFile(path.join(t.scenariosDir, "angry-refund.yaml"), "utf8");
    assert.deepEqual(scenarioSchema.parse(parse(text)).rubric, scenarioSchema.parse(withChecks()).rubric);
    assert.doesNotMatch(text, /stopOnFail: false|critical: false/);
    const ids = (parse(text).rubric as any[]).map((c) => [c.id, c.check?.ignoreCase]);
    assert.deepEqual(ids, [["no-rival", true], ["short", undefined], ["credit", undefined], ["polite", undefined]]);
  });

  it("returns field errors under the check's own paths", async () => {
    await boot();
    const s: any = withChecks();
    s.rubric[0].check = { type: "notContains", pattern: "(" };
    s.rubric[1].check = { type: "maxWords" };
    s.rubric[2].stopOnFail = true;
    s.rubric[3].stopOnFail = true;
    const res = await t.api("POST", "/api/scenarios", s);
    assert.equal(res.status, 422);
    assert.equal(res.body.errors["rubric.0.check.pattern"].code, "invalid_pattern");
    assert.ok(res.body.errors["rubric.1.check.max"]);
    assert.equal(res.body.errors["rubric.2.stopOnFail"].code, "stop_on_fail_needs_per_reply_check");
    assert.equal(res.body.errors["rubric.3.stopOnFail"].code, "stop_on_fail_needs_per_reply_check");
  });
});
