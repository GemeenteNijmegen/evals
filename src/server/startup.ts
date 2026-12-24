import { printable } from "../core/printable.ts";
import { storeFromUrl } from "../blob/from-url.ts";
import { prepareStore } from "../blob/prepare.ts";
import { ConfigError, loadConfig, type AppConfig } from "../core/config.ts";
import { defaultRoleModels, verifyGateway } from "../core/gateway-check.ts";
import { createPromptStore } from "../core/store.ts";
import { createApp, type EvalsApp } from "./app.ts";
import { discoverOidc, type OidcProvider } from "./oidc.ts";

/** Prints the error and exits 1: a startup failure is fatal for every entry point. */
function die(message: string): never {
  console.error(printable(`error: ${message}`));
  process.exit(1);
}

/**
 * Startup shared by the entry points (`main.ts`, `web-function.ts`): reads the configuration, checks the gateway, opens
 * the store (probing that it supports create-only writes, seeding an empty one), reports unusable content, and builds
 * the app. Exits 1 with a message on a fatal problem. `adjust` runs first, on the configuration, for entry-specific
 * rules and settings (it may throw ConfigError or change `host` and `port`).
 */
export async function startApp(adjust?: (config: AppConfig) => void): Promise<{ app: EvalsApp; config: AppConfig }> {
  let config: AppConfig;
  try {
    config = loadConfig();
    adjust?.(config);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return die(e.message);
  }

  // Auth mode: fail fast when the identity provider's discovery document cannot be fetched.
  let oidc: OidcProvider | undefined;
  if (config.oidc) {
    try {
      oidc = await discoverOidc(config.oidc);
      console.log(`oidc ok: ${config.oidc.issuer}`);
    } catch (e) {
      return die((e as Error).message);
    }
  }

  // Fail fast on an unreachable or misconfigured gateway. Without GATEWAY_BASE_URL the app still starts (scenarios and
  // prompts can be edited), but runs and Try it are refused until it is set.
  const { baseUrl } = config.gateway;
  if (baseUrl) {
    try {
      const models = await verifyGateway({ ...config.gateway, baseUrl }, defaultRoleModels(config));
      console.log(`gateway ok: ${baseUrl} offers ${models.length} models`);
    } catch (e) {
      return die((e as Error).message);
    }
  } else {
    console.warn("warning: GATEWAY_BASE_URL is not set; runs and Try it are unavailable");
  }

  // The store must support create-only writes; an empty one is seeded with the example content.
  let store;
  try {
    store = storeFromUrl(config.store);
    await prepareStore(store);
  } catch (e) {
    return die((e as Error).message);
  }

  // Report content the app cannot use, such as flat prompt files left over from before prompt families.
  const { invalid: invalidPrompts } = await createPromptStore(store).list();
  for (const f of invalidPrompts) console.warn(printable(`warning: content/prompts/${f.file}: ${f.errors.join("; ")}`));

  return { app: createApp(config, { store, oidc }), config };
}

/**
 * The address in `AWS_LAMBDA_HTTP_ENDPOINT`, which a Lambda Web Function's app listens on: `host:port`, `http://host:port`
 * or a bare port. Lambda documents `host:port`; the other two forms are accepted for local use.
 */
export function parseHttpEndpoint(value: string): { host: string; port: number } {
  const bad = () => new ConfigError(`AWS_LAMBDA_HTTP_ENDPOINT must be host:port, a URL or a port, got ${JSON.stringify(value)}`);
  if (/^\d+$/.test(value)) value = `0.0.0.0:${value}`;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    throw bad();
  }
  const port = Number(url.port);
  if (!url.hostname || !Number.isInteger(port) || port < 1) throw bad();
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port };
}
