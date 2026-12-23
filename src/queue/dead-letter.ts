import { storeFromUrl } from "../blob/from-url.ts";
import { probeStore } from "../blob/probe.ts";
import { loadConfig } from "../core/config.ts";
import { createDeadLetterHandler, type SqsEvent } from "./handlers.ts";

/**
 * Lambda Event Function entry for the dead-letter queue (handler `dead-letter.handler`): writes the errored conversation file.
 * Needs only `STORE`. A cold start probes the store for create-only writes, like the web entry (see worker.ts).
 */
let started: Promise<ReturnType<typeof createDeadLetterHandler>> | undefined;
async function start() {
  const store = storeFromUrl(loadConfig().store);
  await probeStore(store);
  return createDeadLetterHandler({ store });
}
export const handler = async (event: SqsEvent) => {
  started ??= start().catch((e) => {
    started = undefined; // a failed start is tried again by the next invocation
    throw e;
  });
  return (await started)(event);
};
