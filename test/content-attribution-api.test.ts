import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const scenario = (title: string) => ({
  id: "refund",
  title,
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get a refund.", opening: ["Hi"], maxTurns: 2 },
  rubric: [{ id: "polite", criterion: "Polite." }],
});

let t: TestApp;
afterEach(() => t?.close());
const boot = () => startTestApp({ prompts: { "assistant.md": "You are the assistant." } }).then((a) => (t = a));
const me = async () => (await t.api("GET", "/api/me")).body as { id: string; name: string };

describe("content edit attribution", () => {
  it("a scenario create and save record who and when; the next save replaces it", async () => {
    await boot();
    const user = await me();
    assert.equal((await t.api("POST", "/api/scenarios", scenario("First"))).status, 201);
    const created = (await t.api("GET", "/api/scenarios/refund")).body;
    assert.deepEqual(created.updatedBy, { id: user.id, name: user.name });
    assert.match(created.updatedAt, /^\d{4}-\d\d-\d\dT/);
    assert.equal((await t.api("PUT", "/api/scenarios/refund", scenario("Second"))).status, 200);
    const again = (await t.api("GET", "/api/scenarios/refund")).body;
    assert.equal(again.title, "Second");
    assert.ok(again.updatedAt >= created.updatedAt);
  });

  it("attribution does not change the ETag, so If-Match still works after a save", async () => {
    await boot();
    await t.api("POST", "/api/scenarios", scenario("First"));
    const etag = (await t.api("GET", "/api/scenarios/refund")).headers.get("etag")!;
    const saved = await t.api("PUT", "/api/scenarios/refund", scenario("Second"), { "if-match": etag });
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.get("etag"), (await t.api("GET", "/api/scenarios/refund")).headers.get("etag"));
    const stale = await t.api("PUT", "/api/scenarios/refund", scenario("Third"), { "if-match": etag });
    assert.equal(stale.status, 409);
  });

  it("a refused (conflicting) save records nothing", async () => {
    await boot();
    await t.api("POST", "/api/scenarios", scenario("First"));
    const before = (await t.api("GET", "/api/scenarios/refund")).body.updatedAt;
    await t.api("PUT", "/api/scenarios/refund", scenario("Nope"), { "if-match": '"stale"' });
    assert.equal((await t.api("GET", "/api/scenarios/refund")).body.updatedAt, before);
  });

  it("a hand-made file has no attribution", async () => {
    await boot();
    await t.writeScenario("other.yaml", "id: other\ntitle: O\ncategory: support\nsystemPrompt: assistant\nuser:\n  persona: p\n  goal: g\n  maxTurns: 2\nrubric:\n  - id: a\n    criterion: c\n");
    const body = (await t.api("GET", "/api/scenarios/other")).body;
    assert.equal(body.id, "other");
    assert.equal(body.updatedBy, undefined);
  });

  it("prompt version saves and new versions record who; creating a family records the first version", async () => {
    await boot();
    const user = await me();
    await t.api("POST", "/api/prompts", { id: "fresh", content: "Hello", title: "Fresh", category: "support" });
    const v1 = (await t.api("GET", "/api/prompts/fresh/versions/v1")).body;
    assert.deepEqual(v1.updatedBy, { id: user.id, name: user.name });
    assert.equal((await t.api("GET", "/api/prompts/assistant/versions/v1")).body.updatedBy, undefined);
    assert.equal((await t.api("PUT", "/api/prompts/assistant/versions/v1", { content: "Edited" })).status, 200);
    assert.deepEqual((await t.api("GET", "/api/prompts/assistant/versions/v1")).body.updatedBy, { id: user.id, name: user.name });
    assert.equal((await t.api("POST", "/api/prompts/assistant/versions", { id: "v2", from: "v1", notes: "" })).status, 201);
    const v2 = (await t.api("GET", "/api/prompts/assistant/versions/v2")).body;
    assert.deepEqual(v2.updatedBy, { id: user.id, name: user.name });
  });

  it("adopting a version records who made it current, and the family shows it", async () => {
    await boot();
    const user = await me();
    await t.api("POST", "/api/prompts/assistant/versions", { id: "v2", from: "v1", notes: "" });
    assert.equal((await t.api("GET", "/api/prompts/assistant")).body.currentBy, undefined);
    const adopt = await t.api("PUT", "/api/prompts/assistant/current", { version: "v2" });
    assert.equal(adopt.status, 200);
    assert.deepEqual(adopt.body.currentBy, { id: user.id, name: user.name });
    const family = (await t.api("GET", "/api/prompts/assistant")).body;
    assert.deepEqual(family.currentBy, { id: user.id, name: user.name });
    assert.match(family.currentAt, /^\d{4}-\d\d-\d\dT/);
  });
});
