import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

interface Message {
  id: string;
  body: string;
  receiveCount: number;
  visibleAt: number;
  handle?: string;
}

export interface FakeSqs {
  /** Queue URL of the one queue the fake serves. */
  queueUrl: string;
  /** Every `AmazonSQS.<Action>` called, in order. */
  actions: string[];
  /** Bodies of messages sent and not yet deleted. */
  pending(): string[];
  /** Milliseconds SendMessageBatch waits before it stores the messages (a slow queue). */
  sendDelayMs: number;
  /** SendMessageBatch answers 500 while true (an unavailable queue). */
  failSends: boolean;
  /** Messages for which this returns true are reported as failed in an otherwise successful batch. */
  rejectBody?: (body: string) => boolean;
  close(): Promise<void>;
}

/**
 * A small in-memory SQS (AWS JSON protocol) with one queue: SendMessageBatch, ReceiveMessage (long poll, visibility timeout,
 * ApproximateReceiveCount), DeleteMessage, ChangeMessageVisibility and GetQueueAttributes. No redrive: dead-lettering
 * is the consumer's or the real service's job.
 */
export async function startFakeSqs(): Promise<FakeSqs> {
  const messages: Message[] = [];
  const actions: string[] = [];
  let seq = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const action = String(req.headers["x-amz-target"] ?? "").replace("AmazonSQS.", "");
    actions.push(action);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/x-amz-json-1.0" });
      res.end(JSON.stringify(body));
    };
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("AWS4-HMAC-SHA256 ") || !auth.includes("/sqs/aws4_request")) {
      return reply(403, { __type: "AccessDenied", message: "no signature" });
    }
    const now = () => Date.now();
    let gone = false;
    res.on("close", () => (gone = true));
    switch (action) {
      case "SendMessageBatch": {
        if (fake.failSends) return reply(500, { __type: "InternalFailure", message: "queue unavailable" });
        if (fake.sendDelayMs) await new Promise((r) => setTimeout(r, fake.sendDelayMs));
        const entries = input.Entries as { Id: string; MessageBody: string }[];
        if (!entries.length || entries.length > 10) return reply(400, { __type: "TooManyEntriesInBatchRequest", message: "1 to 10 entries" });
        const accepted = entries.filter((e) => !fake.rejectBody?.(e.MessageBody));
        for (const e of accepted) messages.push({ id: `m${++seq}`, body: e.MessageBody, receiveCount: 0, visibleAt: 0 });
        return reply(200, {
          Successful: accepted.map((e) => ({ Id: e.Id })),
          Failed: entries.filter((e) => !accepted.includes(e)).map((e) => ({ Id: e.Id, Code: "InternalError", SenderFault: false })),
        });
      }
      case "ReceiveMessage": {
        const max = Math.min(input.MaxNumberOfMessages ?? 1, 10);
        const deadline = now() + Math.min(input.WaitTimeSeconds ?? 0, 1) * 1000;
        for (;;) {
          if (gone) return; // the client gave up: do not take messages for nobody
          const out: unknown[] = [];
          for (const m of messages) {
            if (out.length >= max || m.visibleAt > now()) continue;
            m.receiveCount++;
            m.handle = `h${++seq}`;
            m.visibleAt = now() + (input.VisibilityTimeout ?? 30) * 1000;
            out.push({ MessageId: m.id, ReceiptHandle: m.handle, Body: m.body, Attributes: { ApproximateReceiveCount: String(m.receiveCount) } });
          }
          if (out.length || now() >= deadline) return reply(200, out.length ? { Messages: out } : {});
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      case "DeleteMessage": {
        const i = messages.findIndex((m) => m.handle === input.ReceiptHandle);
        if (i >= 0) messages.splice(i, 1);
        return reply(200, {});
      }
      case "ChangeMessageVisibility": {
        const m = messages.find((x) => x.handle === input.ReceiptHandle);
        if (m) m.visibleAt = now() + input.VisibilityTimeout * 1000;
        return reply(200, {});
      }
      case "GetQueueAttributes": {
        const notVisible = messages.filter((m) => m.visibleAt > now()).length;
        return reply(200, {
          Attributes: {
            ApproximateNumberOfMessages: String(messages.length - notVisible),
            ApproximateNumberOfMessagesNotVisible: String(notVisible),
            ApproximateNumberOfMessagesDelayed: "0",
          },
        });
      }
      default:
        return reply(400, { __type: "InvalidAction", message: `unknown action ${action}` });
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const fake: FakeSqs = {
    sendDelayMs: 0,
    failSends: false,
    queueUrl: `http://127.0.0.1:${port}/000000000000/evals-work`,
    actions,
    pending: () => messages.map((m) => m.body),
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
  return fake;
}
