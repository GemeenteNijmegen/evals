import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const LOCAL_ID = createHash("sha256").update("local|local").digest("hex");
let t: TestApp;
afterEach(async () => {
  await t?.close();
});

describe("local identity", () => {
  it("writes the local user blob on first start and leaves it untouched on the next", async () => {
    t = await startTestApp();
    await t.api("GET", "/api/me");
    const first = await t.store.get(`users/${LOCAL_ID}.json`);
    assert.ok(first, "local user blob exists");
    const doc = JSON.parse(first.body);
    assert.deepEqual(
      { id: doc.id, issuer: doc.issuer, subject: doc.subject, name: doc.name, email: doc.email, schemaVersion: doc.schemaVersion },
      { id: LOCAL_ID, issuer: "local", subject: "local", name: "local", email: null, schemaVersion: 1 },
    );
    assert.ok(doc.createdAt && doc.lastLoginAt);

    t = await t.restart();
    await t.api("GET", "/api/me");
    assert.equal((await t.store.get(`users/${LOCAL_ID}.json`))!.body, first.body);
  });

  it("sets req.user on every request: /api/me returns the local user", async () => {
    t = await startTestApp();
    const { status, body } = await t.api("GET", "/api/me");
    assert.equal(status, 200);
    assert.deepEqual(body, { id: LOCAL_ID, name: "local", username: "local", email: null, roles: [] });
  });

  it("attributes a run to the user id", async () => {
    t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." } });
    const scenario = {
      id: "a", title: "A", category: "support", systemPrompt: "assistant",
      user: { persona: "A customer.", goal: "Get help.", opening: ["Hello."], maxTurns: 1 },
      rubric: [{ id: "polite", criterion: "Polite." }],
    };
    assert.equal((await t.api("POST", "/api/scenarios", scenario)).status, 201);
    t.gateway.fallback("test-model", { content: "Hi." });
    t.gateway.fallback("judge-model", { content: JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "r" }] }) });
    const created = await t.api("POST", "/api/runs", { label: "r", model: "test-model", samplesPerScenario: 1 });
    await t.waitForRun(created.body.id);
    const run = JSON.parse((await t.store.get(`runs/${created.body.id}/run.json`))!.body);
    assert.equal(run.createdBy, LOCAL_ID);
  });
});

describe("run attribution", () => {
  const scenario = {
    id: "a", title: "A", category: "support", systemPrompt: "assistant",
    user: { persona: "A customer.", goal: "Get help.", opening: ["Hello."], maxTurns: 1 },
    rubric: [{ id: "polite", criterion: "Polite." }],
  };
  const start = async () => {
    t = await startTestApp({ prompts: { "assistant.md": "You are the assistant.", "assistant/terse.md": "Be terse." }, config: { concurrency: 1 } });
    await t.api("POST", "/api/scenarios", scenario);
    t.gateway.fallback("test-model", { content: "Hi." });
    t.gateway.fallback("judge-model", { content: JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "r" }] }) });
    const res = await t.api("POST", "/api/runs", { label: "pair", model: "test-model", samplesPerScenario: 1, prompt: { family: "assistant", version: "terse" }, compareVersion: "v1" });
    assert.equal(res.status, 201);
    await t.waitForRun(res.body.baselineId);
    await t.waitForRun(res.body.id);
    return res.body as { id: string; baselineId: string };
  };

  it("a compareVersion pair: both runs carry createdBy", async () => {
    const { id, baselineId } = await start();
    for (const r of [id, baselineId]) assert.equal(JSON.parse((await t.store.get(`runs/${r}/run.json`))!.body).createdBy, LOCAL_ID);
  });

  it("serves the starter's name in the runs list, run detail and scorecard sides", async () => {
    const { id, baselineId } = await start();
    const list = (await t.api("GET", "/api/runs")).body.runs;
    assert.deepEqual(list.map((r: any) => r.startedBy), ["local", "local"]);
    assert.equal((await t.api("GET", `/api/runs/${id}`)).body.startedBy, "local");
    const card = (await t.api("GET", `/api/scorecard?candidate=${id}&baseline=${baselineId}`)).body;
    assert.equal(card.candidate.startedBy, "local");
    assert.equal(card.baseline.startedBy, "local");
  });
});
