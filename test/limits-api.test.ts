import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp, type TestAppOptions } from "./harness/app.ts";

const scenario = (over: Record<string, unknown> = {}, user: Record<string, unknown> = {}) => ({
  id: "s",
  title: "S",
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello."], maxTurns: 2, ...user },
  rubric: [{ id: "polite", criterion: "Is polite." }],
  ...over,
});
const withPattern = (pattern: string, stopOnFail = false) =>
  scenario({ rubric: [{ id: "c", criterion: "C.", check: { type: "notContains", pattern }, ...(stopOnFail ? { stopOnFail } : {}) }] }, { maxTurns: 1 });
const yaml = (o: object) => JSON.stringify(o); // JSON is YAML
const pass = '{"verdicts":[{"id":"polite","verdict":"pass","reason":"ok"}]}';

let t: TestApp;
afterEach(() => t?.close());
const boot = async (opts: TestAppOptions = {}) => void (t = await startTestApp({ prompts: { "assistant.md": "You are the assistant." }, ...opts }));
const create = (s: object) => t.api("POST", "/api/scenarios", s);
const tryIt = (s: object, extra: object = {}) => t.api("POST", "/api/try", { scenario: s, model: "test-model", ...extra });
const startRun = (extra: object = {}) => t.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1, ...extra });
const codeOf = (r: { body: any }, field: string) => r.body.errors?.[field]?.code;

/** Runs `f` and checks that the server did not keep everyone else waiting. */
async function quickly<T>(f: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const r = await f();
  const ms = performance.now() - start;
  assert.ok(ms < 3000, `took ${Math.round(ms)} ms`);
  return r;
}

describe("a pattern that takes too long to match", () => {
  for (const pattern of ["(a?|b?){50}\\b", `${"(|)".repeat(50)}\\b`]) {
    it(`is refused when saving: ${pattern.slice(0, 20)}`, async () => {
      await boot();
      const r = await quickly(() => create(withPattern(pattern)));
      assert.equal(r.status, 422);
      assert.equal(codeOf(r, "rubric.0.check.pattern"), "pattern_too_complex");
    });
  }

  for (const stopOnFail of [false, true]) {
    it(`is a field error in Try it (stop on fail: ${stopOnFail})`, async () => {
      await boot();
      t.gateway.fallback("test-model", "a".repeat(60));
      const r = await quickly(() => tryIt(withPattern("(a|a)*b", stopOnFail)));
      assert.equal(r.status, 422);
      assert.equal(codeOf(r, "rubric.0.check.pattern"), "pattern_too_complex");
    });
  }

  it("makes the conversation of a run errored, not failed", async () => {
    await boot();
    assert.equal((await create(withPattern("(a|a)*b"))).status, 201);
    t.gateway.fallback("test-model", "a".repeat(60));
    const run = await quickly(async () => t.waitForRun((await startRun()).body.id));
    assert.equal(run.conversations[0].status, "errored");
    assert.match(run.conversations[0].error, /took too long to match/);
  });

  it("in a stored file only makes that file invalid", async () => {
    await boot({ scenarios: { "bad.yaml": yaml({ ...withPattern("(a?|b?){50}\\b"), id: "bad" }), "s.yaml": yaml(scenario()) } });
    const { body } = await quickly(() => t.api("GET", "/api/scenarios"));
    assert.deepEqual(body.scenarios.map((s: any) => s.id), ["s"]);
    assert.deepEqual(body.invalid.map((f: any) => f.file), ["bad.yaml"]);
  });
});

it("a judge reply with a fence and a very long run of spaces does not block the server", async () => {
  await boot();
  t.gateway.fallback("test-model", "Hi.");
  t.gateway.fallback("judge-model", "```" + " ".repeat(20_000) + "x");
  assert.equal((await quickly(() => tryIt(scenario({}, { maxTurns: 1 })))).status, 502);
  for (const reply of ["```json\n" + pass + "\n```", "```\n" + pass + "```", "  " + pass + "\n"]) {
    t.gateway.fallback("judge-model", reply);
    assert.equal((await tryIt(scenario({}, { maxTurns: 1 }))).status, 200, reply);
  }
});

describe("turns", () => {
  it("are at most 10 when saving, in Try it and for a new version of a stored scenario", async () => {
    await boot({ scenarios: { "s.yaml": yaml(scenario({}, { maxTurns: 11 })) } });
    const { body } = await t.api("GET", "/api/scenarios/s");
    assert.equal(body.user.maxTurns, 11, "a scenario from before the limit can still be read");
    const over = scenario({}, { maxTurns: 11 });
    for (const r of [await create({ ...over, id: "n" }), await tryIt(over), await t.api("PUT", "/api/scenarios/s", over, { "if-match": (await t.api("GET", "/api/scenarios/s")).headers.get("etag")! })]) {
      assert.equal(r.status, 422);
      assert.equal(codeOf(r, "user.maxTurns"), "too_big");
    }
    assert.equal((await create({ ...scenario({}, { maxTurns: 10 }), id: "n" })).status, 201);
  });

  it("stop at 10 while playing a stored scenario that asks for more", async () => {
    await boot({ scenarios: { "s.yaml": yaml(scenario({}, { maxTurns: 1000 })) } });
    t.gateway.fallback("test-model", "Hi.");
    t.gateway.fallback("sim-model", "more");
    t.gateway.fallback("judge-model", pass);
    const run = await t.waitForRun((await startRun()).body.id);
    assert.equal(run.conversations[0].status, "done");
    assert.equal(t.gateway.requestsFor("test-model").length, 10);
  });
});

it("a rubric has at most 50 criteria", async () => {
  await boot();
  const rubric = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, criterion: "C." }));
  assert.equal(codeOf(await create(scenario({ rubric: rubric(51) })), "rubric"), "too_big");
  assert.equal((await create(scenario({ rubric: rubric(50) }))).status, 201);
});

describe("conversations", () => {
  it("are at most 100 per request, both runs of a comparison counted", async () => {
    await boot({
      scenarios: { "a.yaml": yaml(scenario({ id: "a" })), "b.yaml": yaml(scenario({ id: "b" })) },
      prompts: { "assistant.md": "One.", "assistant/v2.md": "Two.", "assistant/v3.md": "Three." },
    });
    for (const m of ["test-model", "sim-model"]) t.gateway.fallback(m, "Hi.");
    t.gateway.fallback("judge-model", pass);
    const r = await startRun({ samplesPerScenario: 51 });
    assert.deepEqual(r.body.errors.samplesPerScenario.params, { count: 102, max: 100 });
    assert.equal(codeOf(r, "samplesPerScenario"), "too_many_conversations");
    const comparison = { prompt: { family: "assistant", version: "v2" }, compareVersion: "v3" };
    assert.deepEqual((await startRun({ ...comparison, samplesPerScenario: 26 })).body.errors.samplesPerScenario.params, { count: 104, max: 100 });
    assert.deepEqual((await t.api("GET", "/api/runs")).body.runs, [], "nothing was started");
    assert.equal((await startRun({ ...comparison, samplesPerScenario: 1 })).status, 201);
  });
});

describe("ids and notes", () => {
  const id = "a".repeat(65);
  it("new ids have at most 64 characters", async () => {
    await boot();
    assert.equal(codeOf(await create(scenario({ id })), "id"), "too_big");
    assert.equal((await create(scenario({ id: id.slice(1) }))).status, 201);
    assert.equal(codeOf(await t.api("POST", "/api/prompts", { id, content: "x" }), "id"), "too_big");
    const etag = (await t.api("GET", "/api/prompts/assistant")).headers.get("etag")!;
    assert.equal(codeOf(await t.api("POST", "/api/prompts/assistant/versions", { id }, { "if-match": etag }), "id"), "too_big");
  });

  it("a stored scenario with a longer id can still be saved", async () => {
    await boot({ scenarios: { "long.yaml": yaml(scenario({ id })) } });
    const etag = (await t.api("GET", `/api/scenarios/${id}`)).headers.get("etag")!;
    assert.equal((await t.api("PUT", `/api/scenarios/${id}`, scenario({ id, title: "New" }), { "if-match": etag })).status, 200);
  });

  it("descriptions and notes have at most 2000 characters", async () => {
    await boot();
    const text = "a".repeat(2001);
    assert.equal(codeOf(await t.api("POST", "/api/prompts", { id: "p", content: "x", description: text }), "description"), "too_big");
    const etag = (await t.api("GET", "/api/prompts/assistant")).headers.get("etag")!;
    assert.equal(codeOf(await t.api("PUT", "/api/prompts/assistant", { title: "T", category: "c", description: text }, { "if-match": etag }), "description"), "too_big");
    assert.equal(codeOf(await t.api("POST", "/api/prompts/assistant/versions", { notes: text }, { "if-match": etag }), "notes"), "too_big");
    assert.equal((await t.api("POST", "/api/prompts/assistant/versions", { notes: text.slice(1) }, { "if-match": etag })).status, 201);
  });

  it("notes from before the limit, with many blank lines, do not slow down a save, and are kept", async () => {
    const notes = "a".repeat(90) + "\n" + " \n".repeat(40_000) + " x";
    await boot({ prompts: { "assistant/v1.md": "One.", "assistant/prompt.yaml": yaml({ title: "A", category: "c", current: "v1", versions: [{ id: "v1", notes }] }) } });
    const etag = (await t.api("GET", "/api/prompts/assistant")).headers.get("etag")!;
    const saved = await quickly(() => t.api("PUT", "/api/prompts/assistant", { title: "New", category: "c" }, { "if-match": etag }));
    assert.equal(saved.status, 200);
    assert.equal((await t.api("GET", "/api/prompts/assistant")).body.versions[0].notes, notes);
  });
});

describe("model parameters", () => {
  it("outside the list are refused in Try it and in a run", async () => {
    await boot({ scenarios: { "s.yaml": yaml(scenario()) } });
    for (const r of [await tryIt(scenario(), { params: { api_base: "http://x", temperature: 0 } }), await startRun({ params: { api_base: "http://x", temperature: 0 } })]) {
      assert.equal(r.status, 422);
      assert.equal(codeOf(r, "params"), "unknown_params");
      assert.equal(r.body.errors.params.params.names, "api_base");
    }
    assert.equal(t.gateway.requests.length, 0);
  });

  it("outside the list in a stored run never reach the gateway", async () => {
    await boot({ scenarios: { "s.yaml": yaml(scenario()) } });
    t.gateway.fallback("test-model", { status: 400 });
    const { id } = (await startRun()).body;
    await t.waitForRun(id);
    const key = `runs/${id}/run.json`;
    const file = (await t.store.get(key))!;
    await t.store.putIfMatch(key, JSON.stringify({ ...JSON.parse(file.body), modelParams: { api_base: "http://x" } }), file.etag);
    t = await t.restart();
    t.gateway.reset();
    assert.equal((await t.api("POST", `/api/runs/${id}/retry-failed`)).status, 202);
    const run = await t.waitForRun(id);
    assert.match(run.conversations[0].error, /unknown model parameter api_base/);
    assert.equal(t.gateway.requests.length, 0);
  });
});

it("cancelling a run stops the conversation in flight before its next turn", async () => {
  await boot({ scenarios: { "s.yaml": yaml(scenario({}, { maxTurns: 10 })) } });
  t.gateway.fallback("test-model", { content: "Hi.", delayMs: 150 });
  t.gateway.fallback("sim-model", "more");
  t.gateway.fallback("judge-model", pass);
  const { id } = (await startRun()).body;
  while (!t.gateway.requestsFor("test-model").length) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await t.api("POST", `/api/runs/${id}/cancel`)).status, 200);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(t.gateway.requestsFor("test-model").length, 1);
  const run = (await t.api("GET", `/api/runs/${id}`)).body;
  assert.equal(run.status, "cancelled");
  assert.equal(run.progress.errored, 0);
});
