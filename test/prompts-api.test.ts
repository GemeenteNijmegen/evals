import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const scenario = (id: string, systemPrompt = "support") => ({
  id,
  title: `Scenario ${id}`,
  category: "customer-support",
  systemPrompt,
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hi"], maxTurns: 1 },
  rubric: [{ id: "polite", criterion: "Polite.", critical: false }],
});

const manifest = `title: Acme support
description: Copy of production.
category: customer-support
current: v1
versions:
  - id: v1
  - id: shorter
    notes: Cut policy section
`;

let t: TestApp;
const boot = async () =>
  (t = await startTestApp({
    prompts: { "support/prompt.yaml": manifest, "support/v1.md": "One", "support/shorter.md": "Short", "sales.md": "Sales" },
  }));
afterEach(async () => {
  await t?.close();
});

describe("prompt families API", () => {
  it("lists families with title, category, current version and scenario count", async () => {
    await boot();
    await t.api("POST", "/api/scenarios", scenario("a"));
    await t.api("POST", "/api/scenarios", scenario("b"));
    await t.api("POST", "/api/scenarios", scenario("c", "sales"));
    const { status, body } = await t.api("GET", "/api/prompts");
    assert.equal(status, 200);
    assert.deepEqual(body.prompts, ["sales", "support"]);
    const support = body.families.find((f: any) => f.id === "support");
    assert.deepEqual(support, {
      id: "support",
      title: "Acme support",
      description: "Copy of production.",
      category: "customer-support",
      current: "v1",
      versions: [{ id: "v1" }, { id: "shorter", notes: "Cut policy section" }],
      scenarioCount: 2,
    });
    assert.equal(body.families.find((f: any) => f.id === "sales").scenarioCount, 1);
  });

  it("creates a family with title, category and a v1 that is current", async () => {
    await boot();
    const res = await t.api("POST", "/api/prompts", { id: "faq-bot", title: "FAQ bot", category: "faq", content: "Answer." });
    assert.equal(res.status, 201);
    assert.equal(await readFile(path.join(t.promptsDir, "faq-bot/v1.md"), "utf8"), "Answer.");
    const f = (await t.api("GET", "/api/prompts/faq-bot")).body;
    assert.equal(f.title, "FAQ bot");
    assert.equal(f.category, "faq");
    assert.equal(f.current, "v1");
    const bad = await t.api("POST", "/api/prompts", { id: "Bad Id", content: " " });
    assert.equal(bad.status, 422);
    assert.deepEqual(Object.keys(bad.body.errors).sort(), ["content", "id"]);
    assert.equal((await t.api("POST", "/api/prompts", { id: "support", content: "x" })).status, 409);
  });

  it("gets a family with versions, notes, per-version run counts and the next free id", async () => {
    await boot();
    const f = (await t.api("GET", "/api/prompts/support")).body;
    assert.equal(f.nextVersionId, "v2");
    assert.deepEqual(f.versions, [
      { id: "v1", runCount: 0 },
      { id: "shorter", notes: "Cut policy section", runCount: 0 },
    ]);
    assert.equal((await t.api("GET", "/api/prompts/nope")).status, 404);
    assert.equal((await t.api("GET", "/api/prompts/..%2Fsecret")).status, 404);
  });

  it("counts the runs that played each version", async () => {
    await boot();
    await t.api("POST", "/api/scenarios", scenario("a"));
    t.gateway.fallback("test-model", { content: "Hello." });
    t.gateway.fallback("judge-model", { content: JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "ok" }] }) });
    for (const prompt of [undefined, undefined, { family: "support", version: "shorter" }]) {
      const run = await t.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1, ...(prompt ? { prompt } : {}) });
      assert.equal(run.status, 201);
      await t.waitForRun(run.body.id);
    }
    const f = (await t.api("GET", "/api/prompts/support")).body;
    assert.deepEqual(f.versions.map((v: any) => [v.id, v.runCount]), [["v1", 2], ["shorter", 1]]);
    const v = (await t.api("GET", "/api/prompts/support/versions/v1")).body;
    assert.equal(v.runCount, 2);
    assert.equal((await t.api("GET", "/api/prompts/support/versions/shorter")).body.runCount, 1);
  });

  it("edits title, description and category", async () => {
    await boot();
    const res = await t.api("PUT", "/api/prompts/support", { title: "Support v2", description: "", category: "sales" });
    assert.equal(res.status, 200);
    const f = (await t.api("GET", "/api/prompts/support")).body;
    assert.equal(f.title, "Support v2");
    assert.equal(f.description, undefined);
    assert.equal(f.category, "sales");
    assert.equal(f.current, "v1");
    assert.deepEqual(f.versions.map((v: any) => v.id), ["v1", "shorter"]);
    const bad = await t.api("PUT", "/api/prompts/support", { title: " ", category: "Bad Category" });
    assert.equal(bad.status, 422);
    assert.deepEqual(Object.keys(bad.body.errors).sort(), ["category", "title"]);
    assert.equal((await t.api("PUT", "/api/prompts/nope", { title: "T", category: "x" })).status, 404);
  });
});

describe("prompt versions API", () => {
  it("creates a version copied from the current one, appended to the manifest", async () => {
    await boot();
    const res = await t.api("POST", "/api/prompts/support/versions", {});
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, { family: "support", id: "v2", content: "One" });
    assert.equal(await readFile(path.join(t.promptsDir, "support/v2.md"), "utf8"), "One");
    const f = (await t.api("GET", "/api/prompts/support")).body;
    assert.deepEqual(f.versions.map((v: any) => v.id), ["v1", "shorter", "v2"]);
    assert.equal(f.nextVersionId, "v3");
  });

  it("copies a chosen source with an id and notes", async () => {
    await boot();
    const res = await t.api("POST", "/api/prompts/support/versions", { from: "shorter", id: "firmer", notes: "Firmer tone" });
    assert.equal(res.status, 201);
    assert.equal(res.body.content, "Short");
    const v = (await t.api("GET", "/api/prompts/support/versions/firmer")).body;
    assert.ok(v.updatedBy && v.updatedAt);
    delete v.updatedBy;
    delete v.updatedAt;
    assert.deepEqual(v, { family: "support", id: "firmer", content: "Short", notes: "Firmer tone", current: false, runCount: 0, used: false });
  });

  it("rejects a taken id, a bad id, an unknown source and an unknown family", async () => {
    await boot();
    assert.equal((await t.api("POST", "/api/prompts/support/versions", { id: "shorter" })).status, 409);
    assert.equal((await t.api("POST", "/api/prompts/support/versions", { id: "Bad Id" })).status, 422);
    assert.equal((await t.api("POST", "/api/prompts/support/versions", { from: "nope" })).status, 422);
    assert.equal((await t.api("POST", "/api/prompts/nope/versions", {})).status, 404);
  });

  it("makes a version current", async () => {
    await boot();
    const res = await t.api("PUT", "/api/prompts/support/current", { version: "shorter" });
    assert.equal(res.status, 200);
    assert.equal((await t.api("GET", "/api/prompts/support")).body.current, "shorter");
    assert.equal((await t.api("GET", "/api/prompts/support/versions/shorter")).body.current, true);
    assert.equal((await t.api("PUT", "/api/prompts/support/current", { version: "nope" })).status, 404);
    assert.equal((await t.api("PUT", "/api/prompts/nope/current", { version: "v1" })).status, 404);
  });

  it("reads and edits a version's text", async () => {
    await boot();
    const v = (await t.api("GET", "/api/prompts/support/versions/shorter")).body;
    assert.deepEqual(v, { family: "support", id: "shorter", content: "Short", notes: "Cut policy section", current: false, runCount: 0, used: false });
    assert.equal((await t.api("PUT", "/api/prompts/support/versions/shorter", { content: "Shorter still" })).status, 200);
    assert.equal(await readFile(path.join(t.promptsDir, "support/shorter.md"), "utf8"), "Shorter still");
    assert.equal((await t.api("PUT", "/api/prompts/support/versions/shorter", { content: " " })).status, 422);
    assert.equal((await t.api("PUT", "/api/prompts/support/versions/nope", { content: "x" })).status, 404);
    assert.equal((await t.api("GET", "/api/prompts/support/versions/nope")).status, 404);
  });

  it("reports a version as used once a run played it", async () => {
    await boot();
    await t.api("POST", "/api/scenarios", scenario("a"));
    t.gateway.fallback("test-model", { content: "Hello." });
    t.gateway.fallback("judge-model", { content: JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "ok" }] }) });
    const run = await t.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1 });
    await t.waitForRun(run.body.id);
    assert.equal((await t.api("GET", "/api/prompts/support/versions/v1")).body.used, true);
    assert.equal((await t.api("GET", "/api/prompts/support/versions/shorter")).body.used, false);
  });
});
