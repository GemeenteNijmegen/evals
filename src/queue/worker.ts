import { storeFromUrl } from "../blob/from-url.ts";
import { probeStore } from "../blob/probe.ts";
import { loadConfig, requireGateway } from "../core/config.ts";
import { createGatewayClient } from "../core/gateway.ts";
import { createWorkerHandler, type SqsEvent } from "./handlers.ts";

/**
 * Lambda Event Function entry for the work queue (handler `worker.handler`). Configuration is the app's own:
 * `STORE`, `GATEWAY_BASE_URL`, `GATEWAY_API_KEY`; `SIMULATOR_*`/`JUDGE_*` are not needed here (they are in the run snapshot).
 * A cold start probes the store for create-only writes, like the web entry: a store that ignores them would let a
 * duplicate delivery overwrite a conversation, so every invocation fails (and the message is retried) until fixed.
 */
let started: Promise<ReturnType<typeof createWorkerHandler>> | undefined;
async function start() {
  const config = loadConfig();
  const store = storeFromUrl(config.store);
  await probeStore(store);
  return createWorkerHandler({ store, gateway: createGatewayClient(requireGateway(config)) });
}
export const handler = async (event: SqsEvent) => {
  started ??= start().catch((e) => {
    started = undefined; // a failed start is tried again by the next invocation
    throw e;
  });
  return (await started)(event);
};
