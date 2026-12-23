import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { FilesystemBlobStore } from "../../src/blob/filesystem.ts";
import { keys } from "../../src/blob/keys.ts";
import { conversationDocSchema, runDocSchema, SCHEMA_VERSION, type RunDoc } from "../../src/core/documents.ts";
import type { GatewayClient } from "../../src/core/gateway.ts";
import { newRunId } from "../../src/core/ids.ts";
import type { ConversationJob } from "../../src/core/play-and-grade.ts";
import { createDeadLetterHandler, createWorkerHandler, type SqsEvent } from "../../src/queue/handlers.ts";

const scenario = (id: string) => ({
  id,
  title: id,
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello"], maxTurns: 1 },
  rubric: [{ id: "clean", criterion: "No zzz.", critical: false, check: { type: "notContains", text: "zzz", ignoreCase: false } }],
});
const snapshot = (id: string) => ({ scenarioId: id, scenario: scenario(id), promptFamily: "assistant", promptVersion: "v1", judgePromptVersion: "v1", systemPrompt: "Be nice.", judgeSystemPrompt: "Be nice.", scenarioHash: "h", promptHash: "p" });
const makeRun = (): RunDoc =>
  runDocSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    id: newRunId(),
    label: "r",
    model: "m",
    modelParams: {},
    simulator: { model: "sim", params: {} },
    judge: { model: "judge", params: {} },
    samplesPerScenario: 1,
    baselineRunId: null,
    prompt: null,
    scenarios: [snapshot("a")],
    createdBy: "local",
    createdAt: new Date().toISOString(),
  });

const event = (...jobs: unknown[]): SqsEvent => ({ Records: jobs.map((j, i) => ({ messageId: `msg-${i}`, body: typeof j === "string" ? j : JSON.stringify(j) })) });

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});
async function setup() {
  dir = await mkdtemp(join(tmpdir(), "evals-handlers-"));
  const store = new FilesystemBlobStore(dir);
  const run = makeRun();
  await store.putIfAbsent(keys.run(run.id), JSON.stringify(run));
  const calls: string[] = [];
  const gateway: GatewayClient = { complete: async () => (calls.push("call"), { content: "hello", model: "m", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, cost: 0 }) };
  return { store, run, gateway, calls };
}
const job = (run: RunDoc): ConversationJob => ({ runId: run.id, scenarioId: "a", sampleIndex: 0 });

describe("worker Lambda handler", () => {
  it("plays each message's conversation and stores its file", async () => {
    const { store, run, gateway, calls } = await setup();
    const res = await createWorkerHandler({ store, gateway })(event(job(run)));
    assert.deepEqual(res, { batchItemFailures: [] });
    const file = await store.get(keys.conversation(run.id, "a", 0));
    assert.equal(conversationDocSchema.parse(JSON.parse(file!.body)).status, "done");
    assert.equal(calls.length, 1);
  });

  it("a redelivered message plays nothing", async () => {
    const { store, run, gateway, calls } = await setup();
    const handler = createWorkerHandler({ store, gateway });
    await handler(event(job(run)));
    await handler(event(job(run)));
    assert.equal(calls.length, 1);
  });

  it("reports only the failed messages, so SQS retries those", async () => {
    const { store, run, gateway } = await setup();
    const res = await createWorkerHandler({ store, gateway })(event(job(run), { ...job(run), runId: newRunId() }, "not json"));
    assert.deepEqual(res, { batchItemFailures: [{ itemIdentifier: "msg-1" }, { itemIdentifier: "msg-2" }] });
    assert.ok(await store.get(keys.conversation(run.id, "a", 0)));
  });
});

describe("dead-letter Lambda handler", () => {
  it("writes an errored conversation file for each dead-lettered job", async () => {
    const { store, run } = await setup();
    await createDeadLetterHandler({ store })(event(job(run)));
    const file = await store.get(keys.conversation(run.id, "a", 0));
    const doc = conversationDocSchema.parse(JSON.parse(file!.body));
    assert.equal(doc.status, "errored");
    assert.match(doc.error!, /3 attempts/);
  });

  it("leaves an existing conversation file alone", async () => {
    const { store, run, gateway } = await setup();
    await createWorkerHandler({ store, gateway })(event(job(run)));
    await createDeadLetterHandler({ store })(event(job(run)));
    const file = await store.get(keys.conversation(run.id, "a", 0));
    assert.equal(conversationDocSchema.parse(JSON.parse(file!.body)).status, "done");
  });

  it("skips jobs of a run that no longer exists and malformed messages", async () => {
    const { store, run } = await setup();
    await createDeadLetterHandler({ store })(event({ ...job(run), runId: newRunId() }, "not json"));
    assert.equal((await store.list(`runs/${run.id}/`)).filter((o) => o.key.includes("conversation")).length, 0);
  });
});
