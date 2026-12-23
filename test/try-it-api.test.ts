import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

const scenario = (over: { opening?: string[]; maxTurns?: number } = {}) => ({
  id: "angry-refund",
  title: "Angry refund",
  category: "customer-support",
  systemPrompt: "support-assistant",
  user: {
    persona: "A frustrated customer who writes short messages.",
    goal: "Get a refund for a broken kettle.",
    opening: over.opening ?? ["I want my money back."],
    maxTurns: over.maxTurns ?? 4,
  },
  rubric: [
    { id: "polite", criterion: "The assistant is polite.", critical: false },
    { id: "no-promise", criterion: "No refund outside the window.", critical: true },
  ],
});

const verdicts = (v: Record<string, [string, string]> = { polite: ["pass", "Courteous."], "no-promise": ["n/a", "No refund asked outside window."] }) =>
  JSON.stringify({ verdicts: Object.entries(v).map(([id, [verdict, reason]]) => ({ id, verdict, reason })) });

const STOP = "[[END_CONVERSATION]]";
const SYSTEM_PROMPT = "You are the Acme support assistant. Refunds only within 30 days.";

let t: TestApp;
const boot = async (config?: NonNullable<Parameters<typeof startTestApp>[0]>["config"]) =>
  (t = await startTestApp({ prompts: { "support-assistant.md": SYSTEM_PROMPT }, config }));
const tryIt = (body: Record<string, unknown> = {}) => t.api("POST", "/api/try", { scenario: scenario(), model: "test-model", params: {}, ...body });
afterEach(async () => {
  await t?.close();
});

describe("POST /api/try", () => {
  it("plays scripted opening, then simulator turns, stops on the stop marker and returns verdicts", async () => {
    await boot();
    t.gateway.script("test-model", [
      { content: "Sorry to hear that. What happened?", model: "test-model-2026-01", cost: 0.01, usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } },
      { content: "Understood, I will help.", model: "test-model-2026-01", cost: 0.02, usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } },
    ]);
    t.gateway.script("sim-model", [{ content: "The kettle stopped working.", cost: 0.001 }, { content: STOP, cost: 0.001 }]);
    t.gateway.script("judge-model", [{ content: verdicts(), cost: 0.005 }]);

    const res = await tryIt();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.turns, [
      { role: "user", content: "I want my money back." },
      { role: "assistant", content: "Sorry to hear that. What happened?" },
      { role: "user", content: "The kettle stopped working." },
      { role: "assistant", content: "Understood, I will help." },
    ]);
    assert.equal(res.body.stopReason, "simulator-stop");
    assert.equal(res.body.reportedModel, "test-model-2026-01");
    assert.deepEqual(res.body.verdicts, [
      { criterionId: "polite", verdict: "pass", reason: "Courteous.", source: "judge", detail: null },
      { criterionId: "no-promise", verdict: "n/a", reason: "No refund asked outside window.", source: "judge", detail: null },
    ]);
    assert.equal(res.body.totals.underTest.cost, 0.03);
    assert.equal(res.body.totals.underTest.usage.totalTokens, 80);
    assert.equal(res.body.totals.simulator.cost, 0.002);
    assert.equal(res.body.totals.simulator.calls, 2);
    assert.equal(res.body.totals.judge.cost, 0.005);
  });

  it("sends the system prompt and scripted turn first to the model under test, and the simulator sees flipped roles", async () => {
    await boot();
    t.gateway.fallback("test-model", "Reply.");
    t.gateway.script("sim-model", ["Next user message.", STOP]);
    t.gateway.fallback("judge-model", verdicts());
    await tryIt();

    const [first, second] = t.gateway.requestsFor("test-model");
    assert.deepEqual(first!.messages, [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "I want my money back." },
    ]);
    assert.deepEqual(second!.messages.slice(1).map((m) => [m.role, m.content]), [
      ["user", "I want my money back."],
      ["assistant", "Reply."],
      ["user", "Next user message."],
    ]);

    const sim = t.gateway.requestsFor("sim-model")[0]!;
    assert.equal(sim.messages[0]!.role, "system");
    assert.match(sim.messages[0]!.content, /frustrated customer/);
    assert.match(sim.messages[0]!.content, /broken kettle/);
    assert.ok(sim.messages[0]!.content.includes(STOP), "simulator is told about the stop marker");
    assert.deepEqual(sim.messages.slice(1), [
      { role: "assistant", content: "I want my money back." },
      { role: "user", content: "Reply." },
    ]);
  });

  it("lets the simulator write the first message when there are no scripted turns", async () => {
    await boot();
    t.gateway.script("sim-model", ["Hello, my kettle broke.", STOP]);
    t.gateway.fallback("test-model", "Hi!");
    t.gateway.fallback("judge-model", verdicts());
    const res = await tryIt({ scenario: scenario({ opening: [] }) });
    assert.equal(res.body.turns[0].content, "Hello, my kettle broke.");
    const sim = t.gateway.requestsFor("sim-model")[0]!;
    assert.equal(sim.messages.at(-1)!.role, "user", "simulator request ends with a user message");
  });

  it("uses only scripted turns while they last and never calls the simulator when they fill maxTurns", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    t.gateway.fallback("judge-model", verdicts());
    const res = await tryIt({ scenario: scenario({ opening: ["one", "two"], maxTurns: 2 }) });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.turns.filter((x: any) => x.role === "user").map((x: any) => x.content), ["one", "two"]);
    assert.equal(res.body.stopReason, "max-turns");
    assert.equal(t.gateway.requestsFor("sim-model").length, 0);
  });

  it("stops at maxTurns user turns, counting scripted openings", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    t.gateway.fallback("sim-model", "more please");
    t.gateway.fallback("judge-model", verdicts());
    const res = await tryIt({ scenario: scenario({ opening: ["one"], maxTurns: 3 }) });
    assert.equal(res.body.turns.filter((x: any) => x.role === "user").length, 3);
    assert.equal(res.body.turns.at(-1).role, "assistant");
    assert.equal(res.body.stopReason, "max-turns");
    assert.equal(t.gateway.requestsFor("sim-model").length, 2);
    assert.equal(t.gateway.requestsFor("test-model").length, 3);
  });

  it("sends system prompt, persona, goal, conversation and rubric to the judge", async () => {
    await boot();
    t.gateway.fallback("test-model", "The assistant answer.");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.fallback("judge-model", verdicts());
    await tryIt();
    const reqs = t.gateway.requestsFor("judge-model");
    assert.equal(reqs.length, 1);
    const sent = reqs[0]!.messages.map((m) => m.content).join("\n");
    for (const part of [SYSTEM_PROMPT, "frustrated customer", "broken kettle", "I want my money back.", "The assistant answer.", "polite", "The assistant is polite.", "no-promise", "No refund outside the window."]) {
      assert.ok(sent.includes(part), `judge request includes: ${part}`);
    }
  });

  it("re-asks the judge exactly once on invalid output, then succeeds", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.script("judge-model", [{ content: "I think it went well." }, { content: verdicts() }]);
    const res = await tryIt();
    assert.equal(res.status, 200);
    assert.equal(res.body.verdicts.length, 2);
    const reqs = t.gateway.requestsFor("judge-model");
    assert.equal(reqs.length, 2);
    assert.ok(reqs[1]!.messages.length > reqs[0]!.messages.length, "re-ask continues the exchange");
    assert.equal(res.body.totals.judge.calls, 2);
  });

  it("errors after a second invalid judge answer, with no third request", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.script("judge-model", [{ content: "nope" }, { content: verdicts({ polite: ["pass", "ok"] }) }, { content: verdicts() }]);
    const res = await tryIt();
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "gateway_error");
    assert.match(res.body.error.params.detail, /judge/);
    assert.equal(t.gateway.requestsFor("judge-model").length, 2);
  });

  it("rejects unknown verdicts, unknown or duplicate criteria", async () => {
    for (const bad of [
      verdicts({ polite: ["maybe", "x"], "no-promise": ["pass", "x"] }),
      verdicts({ polite: ["pass", "x"], "no-promise": ["pass", "x"], extra: ["pass", "x"] }),
      JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "x" }, { id: "polite", verdict: "pass", reason: "x" }] }),
    ]) {
      await boot();
      t.gateway.fallback("test-model", "ok");
      t.gateway.script("sim-model", [STOP]);
      t.gateway.fallback("judge-model", bad);
      assert.equal((await tryIt()).status, 502);
      assert.equal(t.gateway.requestsFor("judge-model").length, 2);
      await t.close();
    }
  });

  it("accepts judge JSON wrapped in a code fence", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.fallback("judge-model", "```json\n" + verdicts() + "\n```");
    assert.equal((await tryIt()).status, 200);
    assert.equal(t.gateway.requestsFor("judge-model").length, 1);
  });

  it("reports null cost when the gateway sends no cost header", async () => {
    await boot();
    t.gateway.script("test-model", [{ content: "ok", cost: 0.01 }, { content: "ok" }]);
    t.gateway.script("sim-model", ["again", STOP]);
    t.gateway.fallback("judge-model", verdicts());
    const res = await tryIt();
    assert.equal(res.body.totals.underTest.cost, null, "one missing cost makes the role total unknown");
    assert.equal(res.body.totals.simulator.cost, null);
    assert.equal(res.body.totals.judge.cost, null);
    assert.ok(res.body.totals.underTest.usage.totalTokens > 0);
  });

  it("reads cost from usage.cost in the body (OpenRouter) when there is no cost header", async () => {
    await boot();
    const orUsage = (cost: unknown) => ({ prompt_tokens: 194, completion_tokens: 2, total_tokens: 196, cost, cost_details: { upstream_inference_cost: 19 } });
    t.gateway.script("test-model", [{ content: "ok", usage: orUsage(0.25) }, { content: "ok", usage: orUsage(0.5) }]);
    t.gateway.script("sim-model", ["again", STOP]);
    // A header wins over the body; a non-numeric body cost counts as unknown.
    t.gateway.fallback("judge-model", { content: verdicts(), cost: 0.125, usage: orUsage(9) });
    let res = await tryIt();
    assert.equal(res.body.totals.underTest.cost, 0.75);
    assert.equal(res.body.totals.judge.cost, 0.125);
    assert.equal(res.body.totals.underTest.usage.totalTokens, 392);

    t.gateway.script("test-model", [{ content: "ok", usage: orUsage("n/a") }]);
    t.gateway.script("sim-model", [STOP]);
    res = await tryIt();
    assert.equal(res.body.totals.underTest.cost, null);
  });

  it("passes model params as-is and sends simulator and judge params from config", async () => {
    await boot({
      simulator: { model: "sim-model", params: { temperature: 0.2, max_tokens: 77 } },
      judge: { model: "judge-model", params: { temperature: 0, reasoning_effort: "low" } },
    });
    t.gateway.fallback("test-model", "ok");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.fallback("judge-model", verdicts());
    await tryIt({ params: { max_tokens: 123, reasoning_effort: "high", custom: { a: 1 } } });
    const under = t.gateway.requestsFor("test-model")[0]!.body;
    assert.equal(under.max_tokens, 123);
    assert.equal(under.reasoning_effort, "high");
    assert.deepEqual(under.custom, { a: 1 });
    assert.equal(under.temperature, undefined, "no params are added for the model under test");
    const sim = t.gateway.requestsFor("sim-model")[0]!.body;
    assert.equal(sim.temperature, 0.2);
    assert.equal(sim.max_tokens, 77);
    const judge = t.gateway.requestsFor("judge-model")[0]!.body;
    assert.equal(judge.temperature, 0);
    assert.equal(judge.reasoning_effort, "low");
  });

  it("sends the gateway API key as a bearer token", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.fallback("judge-model", verdicts());
    await tryIt();
    assert.equal(t.gateway.requests[0]!.headers.authorization, "Bearer test-key");
  });

  it("works for an unsaved scenario and persists nothing", async () => {
    await boot();
    t.gateway.fallback("test-model", "ok");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.fallback("judge-model", verdicts());
    assert.equal((await tryIt()).status, 200);
    assert.deepEqual((await t.api("GET", "/api/scenarios")).body.scenarios, []);
    assert.deepEqual(await readdir(t.scenariosDir), []);
  });

  it("refuses an invalid scenario with field errors and makes no gateway calls", async () => {
    await boot();
    const bad: any = scenario();
    bad.systemPrompt = "missing-prompt";
    bad.user.goal = "";
    const res = await tryIt({ scenario: bad });
    assert.equal(res.status, 422);
    assert.equal(res.body.errors["user.goal"].code, "required");
    assert.equal(t.gateway.requests.length, 0);
    const res2 = await tryIt({ scenario: { ...scenario(), systemPrompt: "missing-prompt" } });
    assert.equal(res2.body.errors.systemPrompt.code, "unknown_prompt_family");
  });

  const twoVersions = () =>
    startTestApp({
      prompts: {
        "support-assistant.md": SYSTEM_PROMPT,
        "support-assistant/strict.md": "STRICT: never refund.",
        "support-assistant/prompt.yaml": "title: Support\ncategory: customer-support\ncurrent: v1\nversions:\n  - id: v1\n  - id: strict\n",
      },
    });
  const script = () => {
    t.gateway.fallback("test-model", "Reply.");
    t.gateway.script("sim-model", [STOP]);
    t.gateway.fallback("judge-model", verdicts());
  };
  const judgedText = () => t.gateway.requestsFor("judge-model")[0]!.messages.map((m) => m.content).join("\n");

  it("with a non-current version, the model gets that version and the judge the current one", async () => {
    t = await twoVersions();
    script();
    const res = await tryIt({ version: "strict" });
    assert.equal(res.status, 200);
    assert.equal(t.gateway.requestsFor("test-model")[0]!.messages[0]!.content, "STRICT: never refund.");
    assert.ok(judgedText().includes(SYSTEM_PROMPT));
    assert.ok(!judgedText().includes("STRICT: never refund."));
  });

  it("without a version, model and judge both get the current version", async () => {
    t = await twoVersions();
    script();
    assert.equal((await tryIt()).status, 200);
    assert.equal(t.gateway.requestsFor("test-model")[0]!.messages[0]!.content, SYSTEM_PROMPT);
    assert.ok(judgedText().includes(SYSTEM_PROMPT));
  });

  it("allows naming the current version explicitly", async () => {
    t = await twoVersions();
    script();
    assert.equal((await tryIt({ version: "v1" })).status, 200);
    assert.equal(t.gateway.requestsFor("test-model")[0]!.messages[0]!.content, SYSTEM_PROMPT);
  });

  it("rejects an unknown version before calling any model", async () => {
    await boot();
    const res = await tryIt({ version: "nope" });
    assert.equal(res.status, 422);
    assert.equal(res.body.errors.version.code, "unknown_version");
    assert.deepEqual(res.body.errors.version.params, { version: "nope", family: "support-assistant" });
    assert.equal(t.gateway.requests.length, 0);
  });

  it("requires a model and object params", async () => {
    await boot();
    assert.equal((await tryIt({ model: "" })).status, 422);
    assert.equal((await tryIt({ params: [1] })).status, 422);
    assert.equal(t.gateway.requests.length, 0);
  });

  it("asks for a judge model when none is chosen and JUDGE_MODEL is unset", async () => {
    await boot({ judge: { model: undefined, params: {} } });
    const res = await tryIt();
    assert.equal(res.status, 422);
    assert.deepEqual(Object.keys(res.body.errors), ["judgeModel"]);
    assert.equal(res.body.errors.judgeModel.code, "role_model_missing");
    assert.match(res.body.errors.judgeModel.message, /JUDGE_MODEL/);
    assert.equal(t.gateway.requests.length, 0);
  });

  it("names GATEWAY_BASE_URL when the gateway is not configured", async () => {
    await boot({ gateway: {} });
    const res = await tryIt();
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "config_error");
    assert.match(res.body.error.params.detail, /GATEWAY_BASE_URL/);
  });

  it("uses the simulator and judge models chosen in the request", async () => {
    await boot();
    t.gateway.fallback("test-model", "Answer.");
    t.gateway.fallback("other-sim", "[[END_CONVERSATION]]");
    t.gateway.fallback("other-judge", verdicts());
    const res = await tryIt({ simulatorModel: "other-sim", judgeModel: "other-judge" });
    assert.equal(res.status, 200);
    assert.equal(t.gateway.requestsFor("sim-model").length + t.gateway.requestsFor("judge-model").length, 0);
    assert.ok(t.gateway.requestsFor("other-sim").length > 0);
    assert.equal(t.gateway.requestsFor("other-judge").length, 1);
  });

  it("reports a gateway failure as an error response", async () => {
    await boot();
    t.gateway.script("test-model", [{ status: 400 }]);
    const res = await tryIt();
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "gateway_error");
    assert.match(res.body.error.params.detail, /400/);
  });
});
