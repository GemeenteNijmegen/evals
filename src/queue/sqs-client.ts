import { credentialsFromEnv, type CredentialsProvider } from "../blob/credentials.ts";
import { signedFetch } from "../blob/signed-fetch.ts";

export interface SqsClientOptions {
  /** Full queue URL, e.g. `https://sqs.eu-west-1.amazonaws.com/123456789012/evals-work` or `http://localhost:9324/000000000000/evals-work`. */
  queueUrl: string;
  /** Default: parsed from an `sqs.<region>.amazonaws.com` queue URL, else AWS_REGION, else us-east-1. */
  region?: string;
  credentials?: CredentialsProvider;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

export interface SqsMessage {
  receiptHandle: string;
  body: string;
  /** How many times SQS has delivered this message, this delivery included. */
  receiveCount: number;
}

/** Region named by an AWS queue URL host (`sqs.<region>.amazonaws.com`), if any. */
export function regionOfQueueUrl(queueUrl: string): string | undefined {
  return /^sqs\.([a-z0-9-]+)\.amazonaws\.com(\.cn)?$/.exec(new URL(queueUrl).hostname)?.[1];
}

/**
 * The few SQS calls the app makes (SendMessageBatch, ReceiveMessage, DeleteMessage, ChangeMessageVisibility,
 * GetQueueAttributes) over the AWS JSON protocol, signed with the same small SigV4 wrapper as the S3 store. No AWS SDK.
 */
export class SqsClient {
  private readonly queueUrl: string;
  private readonly endpoint: URL;
  private readonly request: ReturnType<typeof signedFetch>;

  constructor(options: SqsClientOptions) {
    this.queueUrl = options.queueUrl;
    this.endpoint = new URL(new URL(options.queueUrl).origin + "/");
    const region = options.region ?? regionOfQueueUrl(options.queueUrl) ?? process.env.AWS_REGION ?? "us-east-1";
    this.request = signedFetch({ region, service: "sqs", credentials: options.credentials ?? credentialsFromEnv(), ...(options.fetch ? { fetch: options.fetch } : {}) });
  }

  private async call<T>(action: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const payload = JSON.stringify({ QueueUrl: this.queueUrl, ...input });
    const res = await this.request({
      method: "POST",
      url: this.endpoint,
      headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": `AmazonSQS.${action}` },
      body: payload,
      ...(signal ? { signal } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`SQS ${action} failed: ${res.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Sends at most 10 messages, the SQS maximum. Throws when any of them was not accepted. */
  async sendBatch(bodies: string[]): Promise<void> {
    const out = await this.call<{ Failed?: { Code: string; Message?: string }[] }>("SendMessageBatch", {
      Entries: bodies.map((MessageBody, i) => ({ Id: String(i), MessageBody })),
    });
    const failed = out.Failed ?? [];
    if (failed.length) throw new Error(`SQS SendMessageBatch failed for ${failed.length} of ${bodies.length} messages: ${failed[0]!.Code} ${failed[0]!.Message ?? ""}`.trim());
  }

  async receive(opts: { max: number; waitSeconds: number; visibilityTimeoutSeconds?: number; signal?: AbortSignal }): Promise<SqsMessage[]> {
    const out = await this.call<{ Messages?: { ReceiptHandle: string; Body: string; Attributes?: { ApproximateReceiveCount?: string } }[] }>(
      "ReceiveMessage",
      {
        MaxNumberOfMessages: opts.max,
        WaitTimeSeconds: opts.waitSeconds,
        AttributeNames: ["ApproximateReceiveCount"],
        ...(opts.visibilityTimeoutSeconds === undefined ? {} : { VisibilityTimeout: opts.visibilityTimeoutSeconds }),
      },
      opts.signal,
    );
    return (out.Messages ?? []).map((m) => ({ receiptHandle: m.ReceiptHandle, body: m.Body, receiveCount: Number(m.Attributes?.ApproximateReceiveCount ?? 1) }));
  }

  async delete(receiptHandle: string): Promise<void> {
    await this.call("DeleteMessage", { ReceiptHandle: receiptHandle });
  }

  /** Makes the message visible again after `seconds` (0: at once). */
  async changeVisibility(receiptHandle: string, seconds: number): Promise<void> {
    await this.call("ChangeMessageVisibility", { ReceiptHandle: receiptHandle, VisibilityTimeout: seconds });
  }

  /** Messages waiting, in flight and delayed (approximate on AWS). */
  async depth(): Promise<number> {
    const out = await this.call<{ Attributes: Record<string, string> }>("GetQueueAttributes", {
      AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible", "ApproximateNumberOfMessagesDelayed"],
    });
    return Object.values(out.Attributes).reduce((n, v) => n + Number(v), 0);
  }
}
