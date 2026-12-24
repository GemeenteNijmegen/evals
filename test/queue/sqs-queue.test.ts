import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createSqsPollingQueue, createSqsSender } from "../../src/queue/sqs.ts";
import { workQueueContract } from "../contracts/work-queue.contract.ts";
import { startFakeSqs, type FakeSqs } from "./fake-sqs.ts";

const credentials = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" });

let sqs: FakeSqs;
before(async () => void (sqs = await startFakeSqs()));
after(async () => void (await sqs.close()));

// The fake stands in for SQS; a handler that throws leaves the message to reappear after the visibility delay.
workQueueContract("sqs polling consumer (fake SQS)", ({ concurrency }) => {
  const deadLetters: { job: string; error: unknown }[] = [];
  const q = createSqsPollingQueue<string>({
    queueUrl: sqs.queueUrl,
    region: "eu-west-1",
    credentials,
    concurrency,
    retryDelaySeconds: () => 0,
    waitSeconds: 1,
    onDeadLetter: (job, error) => void deadLetters.push({ job, error }),
  });
  return { queue: q, deadLetters, idle: () => q.idle(), close: () => q.close() };
});

describe("the SQS sender", () => {
  const sender = () => createSqsSender<string>({ queueUrl: sqs.queueUrl, region: "eu-west-1", credentials });

  it("sends in batches of 10, one after another", async () => {
    const jobs = Array.from({ length: 25 }, (_, i) => `job-${i}`);
    const [calls, waiting] = [sqs.actions.length, sqs.pending().length];
    await sender().enqueue(...jobs);
    assert.deepEqual(sqs.actions.slice(calls), Array(3).fill("SendMessageBatch"));
    assert.deepEqual(sqs.pending().slice(waiting).map((b) => JSON.parse(b)), jobs);
  });

  it("rejects when the queue is unavailable or refuses one message, and only for the caller whose message it was", async () => {
    const shared = sender();
    sqs.rejectBody = (body) => body.includes("bad");
    try {
      const mine = shared.enqueue("bad", "good");
      const yours = shared.enqueue("fine");
      await assert.rejects(mine, /failed for 1 of 2 messages: InternalError/);
      await yours;
    } finally {
      sqs.rejectBody = undefined;
    }
    sqs.failSends = true;
    try {
      await assert.rejects(shared.enqueue("a"), /SQS SendMessageBatch failed/);
    } finally {
      sqs.failSends = false;
    }
    await shared.enqueue("c");
  });
});
