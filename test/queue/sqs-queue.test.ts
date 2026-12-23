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
  it("flush rejects when a message could not be sent, then is clean again", async () => {
    const sender = createSqsSender<string>({ queueUrl: sqs.queueUrl, region: "eu-west-1", credentials, onSendError: () => {} });
    sqs.failSends = true;
    try {
      sender.enqueue("a");
      sender.enqueue("b");
      await assert.rejects(sender.flush(), /SQS SendMessage failed/);
    } finally {
      sqs.failSends = false;
    }
    sender.enqueue("c");
    await sender.flush();
  });
});
