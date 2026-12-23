import type { ConversationJob } from "../core/play-and-grade.ts";
import type { WorkQueue } from "../core/work-queue.ts";
import { credentialsFromEnv } from "../blob/credentials.ts";
import { createSqsSender } from "./sqs.ts";

/**
 * The queue named by `QUEUE`:
 * - empty or `in-process`: undefined, the engine plays jobs itself (default).
 * - `sqs://<queue-url>`, e.g. `sqs://https://sqs.eu-west-1.amazonaws.com/123456789012/evals-work`: a sender; the worker
 *   function plays the jobs. Region comes from the URL, else `AWS_REGION`; credentials from the environment or role.
 */
export function queueFromUrl(url: string | undefined, env: Record<string, string | undefined> = process.env): WorkQueue<ConversationJob> | undefined {
  if (!url || url === "in-process") return undefined;
  if (url.startsWith("sqs://")) {
    const queueUrl = url.slice("sqs://".length);
    if (!/^https?:\/\/[^/]+\/[^/]+\/[^/]+$/.test(queueUrl)) throw new Error(`QUEUE=sqs:// needs a queue URL, e.g. sqs://https://sqs.eu-west-1.amazonaws.com/123456789012/evals-work (got ${JSON.stringify(url)}).`);
    const region = env.AWS_REGION || undefined;
    return createSqsSender<ConversationJob>({ queueUrl, credentials: credentialsFromEnv(env), ...(region ? { region } : {}) });
  }
  throw new Error(`QUEUE must be in-process or start with sqs:// (got ${JSON.stringify(url)}).`);
}
