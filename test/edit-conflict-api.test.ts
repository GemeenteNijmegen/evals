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
const boot = async () => {
  t = await startTestApp({ prompts: { "assistant.md": "You are the assistant.", "assistant/short.md": "Be terse." } });
  await t.api("POST", "/api/scenarios", scenario("First"));
};
afterEach(() => t?.close());

const match = (etag: string | null) => ({ "if-match": etag! });

describe("scenario edit conflicts", () => {
  it("saves with the current ETag and refuses a stale one with 409 edit_conflict", async () => {
    await boot();
    const mine = (await t.api("GET", "/api/scenarios/refund")).headers.get("etag");
    const theirs = (await t.api("GET", "/api/scenarios/refund")).headers.get("etag");
    assert.ok(mine && mine === theirs);

    const saved = await t.api("PUT", "/api/scenarios/refund", scenario("Theirs"), match(theirs));
    assert.equal(saved.status, 200);
    assert.notEqual(saved.headers.get("etag"), mine, "a save returns the new ETag");

    const stale = await t.api("PUT", "/api/scenarios/refund", scenario("Mine"), match(mine));
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "edit_conflict");
    assert.equal((await t.api("GET", "/api/scenarios/refund")).body.title, "Theirs");

    const again = await t.api("PUT", "/api/scenarios/refund", scenario("Mine"), match(saved.headers.get("etag")));
    assert.equal(again.status, 200);
  });

  it("notices a file changed outside the app", async () => {
    await boot();
    const etag = (await t.api("GET", "/api/scenarios/refund")).headers.get("etag");
    const { body } = await t.api("GET", "/api/scenarios/refund");
    assert.equal(body.title, "First");
    await t.writeScenario("refund.yaml", (await import("yaml")).stringify(scenario("Edited by hand")));
    const res = await t.api("PUT", "/api/scenarios/refund", scenario("Mine"), match(etag));
    assert.equal(res.status, 409);
  });
});

describe("prompt edit conflicts", () => {
  it("a version save with a stale ETag is refused, with the current one it saves", async () => {
    await boot();
    const url = "/api/prompts/assistant/versions/short";
    const stale = (await t.api("GET", url)).headers.get("etag");
    const first = await t.api("PUT", url, { content: "Be very terse." }, match(stale));
    assert.equal(first.status, 200);
    const refused = await t.api("PUT", url, { content: "Lost update" }, match(stale));
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "edit_conflict");
    assert.equal((await t.api("GET", url)).body.content, "Be very terse.");
    const ok = await t.api("PUT", url, { content: "Fine" }, match(first.headers.get("etag")));
    assert.equal(ok.status, 200);
  });

  it("the manifest ETag guards details, adopting a version and creating a version", async () => {
    await boot();
    const family = "/api/prompts/assistant";
    const stale = (await t.api("GET", family)).headers.get("etag");

    const adopt = await t.api("PUT", `${family}/current`, { version: "short" }, match(stale));
    assert.equal(adopt.status, 200);
    assert.equal(adopt.body.current, "short");

    const details = { title: "Renamed", description: "", category: "support" };
    for (const [method, url, body] of [
      ["PUT", `${family}/current`, { version: "v1" }],
      ["PUT", family, details],
      ["POST", `${family}/versions`, { id: "v9", from: "v1", notes: "" }],
    ] as const) {
      const r = await t.api(method, url, body, match(stale));
      assert.equal(r.status, 409, `${method} ${url}`);
      assert.equal(r.body.error.code, "edit_conflict");
    }
    assert.equal((await t.api("GET", family)).body.current, "short", "nothing was lost");
    assert.equal((await t.api("GET", `${family}/versions/v9`)).status, 404, "no half-created version");

    const fresh = (await t.api("GET", family)).headers.get("etag");
    assert.equal((await t.api("PUT", family, details, match(fresh))).status, 200);
  });
});

describe("saves without If-Match", () => {
  it("are refused with 428 if_match_required, for every content save, and change nothing", async () => {
    await boot();
    const saves: [string, string, unknown][] = [
      ["PUT", "/api/scenarios/refund", scenario("Without")],
      ["PUT", "/api/prompts/assistant", { title: "T", description: "", category: "support" }],
      ["PUT", "/api/prompts/assistant/current", { version: "short" }],
      ["POST", "/api/prompts/assistant/versions", { id: "v3", from: "v1", notes: "" }],
      ["PUT", "/api/prompts/assistant/versions/short", { content: "Without" }],
    ];
    for (const [method, url, body] of saves) {
      const r = await t.api(method, url, body, { "x-test-no-if-match": "" });
      assert.equal(r.status, 428, `${method} ${url}`);
      assert.equal(r.body.error.code, "if_match_required");
    }
    assert.equal((await t.api("GET", "/api/scenarios/refund")).body.title, "First");
    assert.equal((await t.api("GET", "/api/prompts/assistant/versions/short")).body.content, "Be terse.");
  });
});
