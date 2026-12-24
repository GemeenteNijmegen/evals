import { unknownParams, unknownParamsMessage } from "./model-params.ts";
import path from "node:path";
import { fieldError, type FieldErrors } from "./errors.ts";

export interface AppConfig {
  port: number;
  /** Interface to listen on (HOST; default 127.0.0.1). A non-loopback host needs allowUnauthenticated. */
  host: string;
  /** ALLOW_UNAUTHENTICATED=true: the app may be exposed beyond loopback with no login. Turns the Host-header guard off. */
  allowUnauthenticated: boolean;
  /** Where all content lives: `file:///abs/path` or `file://./relative` (STORE; default `file://./data`). */
  store: string;
  /** Where conversations are played: `in-process` (default) or `sqs://<queue-url>` (QUEUE); a worker function plays them. */
  queue?: string;
  /** Directory of static UI files (index.html, styles.css, dist/app.js). */
  webDir: string;
  gateway: {
    baseUrl?: string;
    apiKey?: string;
    /** Per-attempt request timeout (GATEWAY_TIMEOUT_MS; default 120000). */
    timeoutMs?: number;
    /** Retry backoff knobs; defaults live in gateway.ts. Set small in tests. */
    retryBaseDelayMs?: number;
    retryMaxDelayMs?: number;
  };
  /** Default simulator and judge models (SIMULATOR_MODEL / JUDGE_MODEL); a run or Try it can pick others. */
  simulator: { model?: string; params: Record<string, unknown> };
  judge: { model?: string; params: Record<string, unknown> };
  concurrency: number;
  /** Auth mode: set when OIDC_ISSUER is. Absent means local mode (no login; every request acts as the `local` user). */
  oidc?: OidcConfig;
}

/** OpenID Connect relying-party settings (auth mode). Nothing here is specific to one identity provider. */
export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Public base URL without a trailing slash; the redirect URI is `${appUrl}/auth/callback`. `Host` is never trusted for this. */
  appUrl: string;
  /** The role the roles claim must contain to get in. */
  requiredRole: string;
  /** Dot path of the roles claim in the ID token (`roles`, `resource_access.<client>.roles`, `realm_access.roles`). */
  rolesClaim: string;
  /** Claim holding the display name; `preferred_username` is the fallback. */
  nameClaim: string;
  /** Absolute session lifetime. */
  sessionTtlHours: number;
  /** `local`: logout ends this app's session only. `idp`: it also redirects to the IdP's end-session endpoint. */
  logout: "local" | "idp";
}

/** Reads the configuration from the environment. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AppConfig {
  const oidc = loadOidc(env);
  const host = env.HOST || (oidc ? "0.0.0.0" : "127.0.0.1");
  const allowUnauthenticated = env.ALLOW_UNAUTHENTICATED === "true";
  // Auth mode has a login, so any HOST is fine there.
  if (!oidc && !["127.0.0.1", "::1", "localhost"].includes(host.toLowerCase()) && !allowUnauthenticated) {
    throw new ConfigError(`HOST=${host} exposes the app without login; set ALLOW_UNAUTHENTICATED=true to allow it, or use HOST=127.0.0.1`);
  }
  return {
    port: int(env.PORT, 3000, "PORT"),
    host,
    allowUnauthenticated,
    store: env.STORE || "file://./data",
    queue: env.QUEUE || "in-process",
    webDir: path.resolve(cwd, "web"),
    gateway: {
      baseUrl: env.GATEWAY_BASE_URL || undefined,
      apiKey: env.GATEWAY_API_KEY || undefined,
      timeoutMs: env.GATEWAY_TIMEOUT_MS ? int(env.GATEWAY_TIMEOUT_MS, 0, "GATEWAY_TIMEOUT_MS") : undefined,
      retryBaseDelayMs: env.GATEWAY_RETRY_BASE_DELAY_MS ? int(env.GATEWAY_RETRY_BASE_DELAY_MS, 0, "GATEWAY_RETRY_BASE_DELAY_MS") : undefined,
      retryMaxDelayMs: env.GATEWAY_RETRY_MAX_DELAY_MS ? int(env.GATEWAY_RETRY_MAX_DELAY_MS, 0, "GATEWAY_RETRY_MAX_DELAY_MS") : undefined,
    },
    simulator: { model: env.SIMULATOR_MODEL || undefined, params: json(env.SIMULATOR_PARAMS, "SIMULATOR_PARAMS") },
    judge: { model: env.JUDGE_MODEL || undefined, params: json(env.JUDGE_PARAMS, "JUDGE_PARAMS") },
    concurrency: int(env.CONCURRENCY, 4, "CONCURRENCY"),
    oidc,
  };
}

/** The auth settings; undefined without OIDC_ISSUER, a ConfigError naming the missing variable otherwise. */
function loadOidc(env: NodeJS.ProcessEnv): OidcConfig | undefined {
  const issuer = env.OIDC_ISSUER?.trim();
  if (!issuer) return undefined;
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) throw new ConfigError(`OIDC_ISSUER is set, so ${name} is required`);
    return v;
  };
  const logout = env.OIDC_LOGOUT?.trim() || "local";
  if (logout !== "local" && logout !== "idp") throw new ConfigError(`OIDC_LOGOUT must be local or idp, got ${logout}`);
  return {
    issuer,
    clientId: need("OIDC_CLIENT_ID"),
    clientSecret: need("OIDC_CLIENT_SECRET"),
    appUrl: need("APP_URL").replace(/\/+$/, ""),
    requiredRole: need("OIDC_REQUIRED_ROLE"),
    rolesClaim: env.OIDC_ROLES_CLAIM?.trim() || "roles",
    nameClaim: env.OIDC_NAME_CLAIM?.trim() || "name",
    sessionTtlHours: int(env.SESSION_TTL_HOURS, 8, "SESSION_TTL_HOURS"),
    logout,
  };
}

/** True for the loopback names the app accepts as HOST (and as a request's Host hostname). */
export function isLoopbackHost(host: string): boolean {
  return ["127.0.0.1", "::1", "[::1]", "localhost"].includes(host.toLowerCase());
}

function int(v: string | undefined, fallback: number, name: string): number {
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer, got "${v}"`);
  return n;
}

function json(v: string | undefined, name: string): Record<string, unknown> {
  if (!v) return {}; // send nothing extra by default: current Claude models reject non-default sampling params
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {}
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${name} must be a JSON object, got "${v}"`);
  const unknown = unknownParams(parsed);
  if (unknown.length) throw new Error(`${name}: ${unknownParamsMessage(unknown)}`);
  return parsed as Record<string, unknown>;
}

/** A required setting is missing; the message names the environment variable to set. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** Gateway settings with the URL required; throws ConfigError naming GATEWAY_BASE_URL when it is missing. */
export function requireGateway(config: AppConfig) {
  if (!config.gateway.baseUrl) throw new ConfigError("missing configuration: set GATEWAY_BASE_URL in .env");
  return { ...config.gateway, baseUrl: config.gateway.baseUrl };
}

/** Simulator and judge models picked for one request (run or Try it); omitted means the .env default. */
export interface RoleModelChoice {
  simulatorModel?: unknown;
  judgeModel?: unknown;
}

/**
 * The simulator and judge for one request: the chosen model, else SIMULATOR_MODEL / JUDGE_MODEL. Params always come
 * from .env. `errors` (keyed by field: simulatorModel, judgeModel) is non-empty when a model is missing or not text.
 */
export function chooseRoleModels(config: AppConfig, choice: RoleModelChoice = {}) {
  const errors: FieldErrors = {};
  const pick = (given: unknown, fallback: string | undefined, field: string, role: "simulator" | "judge", envVar: string): string => {
    if (given !== undefined && given !== null && typeof given !== "string") {
      errors[field] = fieldError("invalid_type", "must be text", { expected: "string" });
      return "";
    }
    const model = given?.trim() || fallback || "";
    if (!model) errors[field] = fieldError("role_model_missing", `choose a ${role} model (or set ${envVar} in .env as the default)`, { role, envVar });
    return model;
  };
  return {
    simulator: { model: pick(choice.simulatorModel, config.simulator.model, "simulatorModel", "simulator", "SIMULATOR_MODEL"), params: config.simulator.params },
    judge: { model: pick(choice.judgeModel, config.judge.model, "judgeModel", "judge", "JUDGE_MODEL"), params: config.judge.params },
    errors,
  };
}

/** Loads `.env` from the working directory into process.env; a missing file is fine. */
export function loadDotEnv(): void {
  try {
    process.loadEnvFile();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
