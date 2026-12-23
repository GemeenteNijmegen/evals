import { isLoopbackHost, loadDotEnv } from "../core/config.ts";
import { startApp } from "./startup.ts";

loadDotEnv();

const { app, config } = await startApp();
const { port, host } = config;
app.listen(port, host, (err?: Error) => {
  if (err) {
    console.error(`cannot listen on ${host}:${port}: ${err.message}`);
    process.exit(1);
  }
  console.log(`evals listening on http://${host.includes(":") ? `[${host}]` : host}:${port}`);
  if (!config.oidc && !isLoopbackHost(host)) console.warn(`warning: listening on ${host} with ALLOW_UNAUTHENTICATED=true; anyone who can reach this port can use the app (and spend the gateway key) without login`);
});
