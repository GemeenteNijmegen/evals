import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import type { BlobStore } from "../../src/blob/store.ts";
import { createGatewayClient } from "../../src/core/gateway.ts";
import { requireGateway } from "../../src/core/config.ts";
import { SqsClient } from "../../src/queue/sqs-client.ts";
import { failConversation } from "../../src/core/play-and-grade.ts";
import { createWorkerHandler } from "../../src/queue/handlers.ts";
import { startTestApp, type TestApp } from "../harness/app.ts";
import { startFakeSqs, type FakeSqs } from "./fake-sqs.ts";

const scenario = (id: string) => ({
  id,
  title: `Scenario ${id}`,
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello, I need help."], maxTurns: 1 },
  rubric: [{ id: "polite", criterion: "The assistant is polite.", critical: false }],
});
const judgeJson = JSON.stringify({ verdicts: [{ id: "polite", verdict: "pass", reason: "polite" }] });

let sqs: FakeSqs;
let t: TestApp | undefined;
before(async () => {
  sqs = await startFakeSqs();
  Object.assign(process.env, { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret", AWS_REGION: "eu-west-1" });
});
after(async () => void (await sqs.close()));
afterEach(async () => void (await t?.close()));

async function boot(queue: string) {
  t = await startTestApp({ prompts: { "assistant.md": "You are the Acme assistant." }, config: { queue } });
  for (const id of ["a", "b"]) assert.equal((await t.api("POST", "/api/scenarios", scenario(id))).status, 201);
  t.gateway.fallback("test-model", { content: "Happy to help.", model: "test-model-2026-01", cost: 0.01 });
  t.gateway.fallback("judge-model", { content: judgeJson, cost: 0.002 });
  return t;
}

/** What the worker Lambda's event source mapping does: hand received messages to the handler, delete the ones it did not report failed. */
function startEventSourceMapping(app: TestApp, store: BlobStore) {
  const client = new SqsClient({ queueUrl: sqs.queueUrl, region: "eu-west-1", credentials: async () => ({ accessKeyId: "AKID", secretAccessKey: "secret" }) });
  const handler = createWorkerHandler({ store, gateway: createGatewayClient(requireGateway(app.config)) });
  const abort = new AbortController();
  const loop = (async () => {
    while (!abort.signal.aborted) {
      const messages = await client.receive({ max: 1, waitSeconds: 1, signal: abort.signal }).catch(() => []);
      if (!messages.length) continue;
      const { batchItemFailures } = await handler({ Records: messages.map((m) => ({ messageId: m.receiptHandle, body: m.body })) });
      for (const m of messages) if (!batchItemFailures.some((f) => f.itemIdentifier === m.receiptHandle)) await client.delete(m.receiptHandle);
    }
  })();
  return async () => (abort.abort(), await loop);
}

/** The files of a run keyed by their name under the run, with what differs between runs (ids, times, latency) blanked. */
async function filesOf(store: BlobStore, runId: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const { key } of await store.list(`runs/${runId}/`)) {
    const doc = JSON.parse((await store.get(key))!.body);
    for (const field of ["id", "runId", "createdAt", "finishedAt", "latencyMs"]) if (field in doc) doc[field] = "~";
    out[key.slice(`runs/${runId}/`.length)] = doc;
  }
  return out;
}

describe("a run played through SQS", () => {
  it("produces the same files as the in-process queue", async () => {
    const inProcess = await boot("in-process");
    const first = await inProcess.waitForRun((await inProcess.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 2 })).body.id);
    const expected = await filesOf(inProcess.store, first.id);
    await inProcess.close();

    const app = await boot(`sqs://${sqs.queueUrl}`);
    const stop = startEventSourceMapping(app, app.store);
    try {
      const created = await app.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 2 });
      assert.equal(created.status, 201);
      const run = await app.waitForRun(created.body.id);
      assert.equal(run.status, "done");
      const actual = await filesOf(app.store, run.id);
      assert.equal(Object.keys(expected).filter((k) => k.includes("conversation")).length, 4);
      assert.deepEqual(actual, expected);
    } finally {
      await stop();
    }
    assert.deepEqual(sqs.pending(), []);
    assert.equal(sqs.actions.filter((a) => a === "SendMessageBatch").length, 1, "all conversations in one batch");
  });

  it("only enqueues in the web process: nothing is played without a worker", async () => {
    const app = await boot(`sqs://${sqs.queueUrl}`);
    const before = sqs.pending().length;
    const created = await app.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1 });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(sqs.pending().length - before, 2);
    assert.equal((await app.api("GET", `/api/runs/${created.body.id}`)).body.status, "running");
    assert.equal(app.gateway.requests.length, 0);
    // clean the queue for other tests
    const client = new SqsClient({ queueUrl: sqs.queueUrl, region: "eu-west-1", credentials: async () => ({ accessKeyId: "a", secretAccessKey: "b" }) });
    for (const m of await client.receive({ max: 10, waitSeconds: 0 })) await client.delete(m.receiptHandle);
  });

  it("has sent every message before it responds (a Web Function does no work after the response)", async () => {
    const app = await boot(`sqs://${sqs.queueUrl}`);
    const before = sqs.pending().length;
    sqs.sendDelayMs = 150;
    try {
      const created = await app.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1 });
      assert.equal(created.status, 201);
      assert.equal(sqs.pending().length - before, 2, "both conversations were queued before the response");
    } finally {
      sqs.sendDelayMs = 0;
    }
    const client = new SqsClient({ queueUrl: sqs.queueUrl, region: "eu-west-1", credentials: async () => ({ accessKeyId: "a", secretAccessKey: "b" }) });
    for (const m of await client.receive({ max: 10, waitSeconds: 0 })) await client.delete(m.receiptHandle);
  });

  it("does not resume at startup: the queue is durable, so a restart would only double the messages", async () => {
    const app = await boot(`sqs://${sqs.queueUrl}`);
    await app.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1 });
    const sent = sqs.actions.filter((a) => a === "SendMessageBatch").length;
    const again = await app.restart();
    t = again;
    assert.equal((await again.api("GET", "/api/runs")).status, 200); // the engine has finished starting
    assert.equal(sqs.actions.filter((a) => a === "SendMessageBatch").length, sent);
    const client = new SqsClient({ queueUrl: sqs.queueUrl, region: "eu-west-1", credentials: async () => ({ accessKeyId: "a", secretAccessKey: "b" }) });
    for (const m of await client.receive({ max: 10, waitSeconds: 0 })) await client.delete(m.receiptHandle);
  });

  it("fails createRun with a coded error when the queue is unavailable, leaving no run stuck as running", async () => {
    const app = await boot(`sqs://${sqs.queueUrl}`);
    sqs.failSends = true;
    try {
      const created = await app.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1 });
      assert.equal(created.status, 503);
      assert.equal(created.body.error.code, "queue_error");
      const { runs } = (await app.api("GET", "/api/runs")).body;
      assert.deepEqual(runs.map((r: { status: string }) => r.status), ["cancelled"]);
    } finally {
      sqs.failSends = false;
    }
  });

  it("fails retry-failed with a coded error and leaves the errored conversations errored (no orphaned retrying markers)", async () => {
    const app = await boot(`sqs://${sqs.queueUrl}`);
    const id = (await app.api("POST", "/api/runs", { label: "r", model: "test-model", params: {}, samplesPerScenario: 1 })).body.id;
    for (const scenarioId of ["a", "b"]) await failConversation(app.store, { runId: id, scenarioId, sampleIndex: 0 }, "boom");
    assert.equal((await app.api("GET", `/api/runs/${id}`)).body.progress.errored, 2);
    sqs.failSends = true;
    try {
      const r = await app.api("POST", `/api/runs/${id}/retry-failed`);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, "queue_error");
    } finally {
      sqs.failSends = false;
    }
    const run = (await app.api("GET", `/api/runs/${id}`)).body;
    assert.equal(run.progress.errored, 2);
    assert.equal(run.progress.pending, 0);
    const client = new SqsClient({ queueUrl: sqs.queueUrl, region: "eu-west-1", credentials: async () => ({ accessKeyId: "a", secretAccessKey: "b" }) });
    for (const m of await client.receive({ max: 10, waitSeconds: 0 })) await client.delete(m.receiptHandle);
  });
});
