import { ConfigError, loadDotEnv } from "../core/config.ts";
import { parseHttpEndpoint, startApp } from "./startup.ts";

/**
 * Lambda Web Function entry: the same Express app as `main.ts`, listening on `AWS_LAMBDA_HTTP_ENDPOINT` instead of
 * `HOST:PORT`. Environments come and go, so the app does no work after a response and keeps nothing in memory across
 * requests except the document cache (see docs/deploy-aws.md).
 */
loadDotEnv();

const { app, config } = await startApp((config) => {
  // The function URL is public, so the entry needs login (OIDC_ISSUER) unless ALLOW_UNAUTHENTICATED=true. Either way the
  // Host-header guard is off, as it must be: requests carry the function URL's hostname.
  if (!config.oidc && !config.allowUnauthenticated) throw new ConfigError("the Web Function entry exposes the app without login; set OIDC_ISSUER (auth mode), or ALLOW_UNAUTHENTICATED=true to allow it");
  // Work after the response is not done: an in-process queue would play the conversations after replying.
  if (!config.queue?.startsWith("sqs://")) throw new ConfigError("the Web Function entry needs QUEUE=sqs://<queue-url>: an in-process queue would play conversations after the response");
  const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
  if (!endpoint) throw new ConfigError("AWS_LAMBDA_HTTP_ENDPOINT is not set; this entry only runs as a Lambda Web Function (use `npm start` elsewhere)");
  Object.assign(config, parseHttpEndpoint(endpoint));
});
app.listen(config.port, config.host, () => console.log(`evals listening on http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port} (Lambda Web Function)`));
