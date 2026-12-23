import assert from "node:assert/strict";
import { prepareStore } from "../src/blob/prepare.ts";
import { FilesystemBlobStore } from "../src/blob/filesystem.ts";
import { createPromptStore } from "../src/core/store.ts";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const scenario = (id: string, category: string, title = `Title ${id}`) => `
id: ${id}
title: ${title}
category: ${category}
systemPrompt: support-assistant
user:
  persona: A customer.
  goal: Get help.
  maxTurns: 3
rubric:
  - id: polite
    criterion: The assistant is polite.
`;

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

describe("GET /api/scenarios", () => {
  it("lists valid scenarios with id, title, category and prompt", async () => {
    t = await startTestApp({ scenarios: { "a.yaml": scenario("a", "billing"), "b.yml": scenario("b", "support") } });
    const { status, body } = await t.api("GET", "/api/scenarios");
    assert.equal(status, 200);
    assert.deepEqual(body.scenarios, [
      { id: "a", title: "Title a", category: "billing", systemPrompt: "support-assistant" },
      { id: "b", title: "Title b", category: "support", systemPrompt: "support-assistant" },
    ]);
    assert.deepEqual(body.invalid, []);
  });

  it("reports invalid files instead of dropping them", async () => {
    t = await startTestApp({
      scenarios: {
        "good.yaml": scenario("good", "billing"),
        "no-rubric.yaml": scenario("no-rubric", "billing").replace(/rubric:[\s\S]*/, "rubric: []\n"),
        "broken.yaml": "id: [unclosed\n",
        "zdup.yaml": scenario("good", "billing"),
      },
    });
    const { body } = await t.api("GET", "/api/scenarios");
    assert.deepEqual(body.scenarios.map((s: { id: string }) => s.id), ["good"]);
    const byFile = Object.fromEntries(body.invalid.map((f: { file: string; errors: string[] }) => [f.file, f.errors]));
    assert.deepEqual(Object.keys(byFile).sort(), ["broken.yaml", "no-rubric.yaml", "zdup.yaml"]);
    assert.match(byFile["no-rubric.yaml"][0], /^rubric:/);
    assert.match(byFile["broken.yaml"][0], /YAML/);
    assert.match(byFile["zdup.yaml"][0], /duplicate/);
  });

  it("returns an empty list for empty directories", async () => {
    t = await startTestApp();
    const { body } = await t.api("GET", "/api/scenarios");
    assert.deepEqual(body, { scenarios: [], invalid: [] });
  });

  it("picks up files added after boot", async () => {
    t = await startTestApp();
    await t.writeScenario("late.yaml", scenario("late", "x"));
    const { body } = await t.api("GET", "/api/scenarios");
    assert.equal(body.scenarios.length, 1);
  });
});

describe("harness", () => {
  it("routes requests to the stub gateway per model and records them", async () => {
    t = await startTestApp();
    t.gateway.script("judge-model", [{ content: "hi", cost: 0.25, model: "real-model" }]);
    const res = await fetch(`${t.gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "judge-model", messages: [{ role: "user", content: "q" }] }),
    });
    assert.equal(res.headers.get("x-litellm-response-cost"), "0.25");
    const json = (await res.json()) as any;
    assert.equal(json.model, "real-model");
    assert.equal(json.choices[0].message.content, "hi");
    assert.equal(t.gateway.requestsFor("judge-model").length, 1);
    const err = await fetch(`${t.gateway.baseUrl}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "judge-model" }) });
    assert.equal(err.status, 500);
    const unprefixed = await fetch(`${t.gateway.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "judge-model" }) });
    assert.equal(unprefixed.status, 404);
  });

  it("restart boots a second instance over the same directories", async () => {
    t = await startTestApp({ scenarios: { "a.yaml": scenario("a", "x") } });
    t = await t.restart();
    const { body } = await t.api("GET", "/api/scenarios");
    assert.equal(body.scenarios.length, 1);
  });
});

describe("example content", () => {
  it("the example scenario in examples/content is valid and its prompt exists", async () => {
    const yaml = await readFile("examples/content/scenarios/refund-outside-policy.yaml", "utf8");
    const seeded = new FilesystemBlobStore(path.join(await mkdtemp(path.join(os.tmpdir(), "seed-")), "s"));
    await prepareStore(seeded);
    const { families, invalid } = await createPromptStore(seeded).list();
    assert.deepEqual(invalid, []);
    assert.equal(families[0]!.id, "support-assistant");
    t = await startTestApp({ scenarios: { "refund-outside-policy.yaml": yaml } });
    const { body } = await t.api("GET", "/api/scenarios");
    assert.deepEqual(body.invalid, []);
    assert.equal(body.scenarios[0].category, "customer-support");
  });
});

describe("static UI", () => {
  it("serves index.html at /", async () => {
    t = await startTestApp();
    const res = await fetch(t.baseUrl + "/");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<main id="app">/);
  });
});
