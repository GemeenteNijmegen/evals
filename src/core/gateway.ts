import { unknownParams, unknownParamsMessage } from "./model-params.ts";

/**
 * Gateway client: the single place that talks to the LiteLLM (OpenAI chat-completions) gateway.
 * Non-streaming, `fetch` only. Retries with backoff live inside `complete`.
 */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface Completion {
  content: string;
  /** Model name the gateway reports having used (falls back to the requested alias). */
  model: string;
  usage: Usage;
  /** USD from the `x-litellm-response-cost` header (LiteLLM) or `usage.cost` (OpenRouter); null when neither is reported. */
  cost: number | null;
}

export interface CompleteRequest {
  model: string;
  messages: ChatMessage[];
  /** Extra request-body params; only those in model-params.ts, anything else is an error. */
  params?: Record<string, unknown>;
}

export interface GatewayClient {
  complete(req: CompleteRequest): Promise<Completion>;
}

/** The gateway answered with an error or something that is not a chat completion. */
export class GatewayError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "GatewayError";
    this.status = status;
  }
}

/** Total attempts per call: the first try plus two retries. */
export const MAX_ATTEMPTS = 3;
/** Per-attempt request timeout; generous because reasoning models can think for a long time. */
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
/** Upper bound for a single backoff wait, including a gateway-supplied Retry-After. */
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

export interface GatewayClientOptions {
  baseUrl: string;
  apiKey?: string;
  /** Per-attempt timeout in ms (default 120000). */
  timeoutMs?: number;
  /** First backoff wait in ms; doubles per attempt, with full jitter (default 500). Tests set this to ~0. */
  retryBaseDelayMs?: number;
  /** Cap for every wait, Retry-After included (default 30000). */
  retryMaxDelayMs?: number;
}

/**
 * `<base>/v1/<path>`: LiteLLM and most OpenAI-compatible providers serve their API under `/v1`. A base URL that
 * already ends in `/v1` (or a trailing slash) is not doubled, so both `https://host` and `https://host/v1` work.
 */
export function gatewayUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/${path}`;
}

const isRetryableStatus = (status: number) => status === 429 || status >= 500;
const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

/** Parses a Retry-After header (delta-seconds or HTTP date) to milliseconds, or undefined. */
function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export function createGatewayClient(opts: GatewayClientOptions): GatewayClient {
  const url = gatewayUrl(opts.baseUrl, "chat/completions");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseDelay = opts.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelay = opts.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;

  /** One HTTP attempt. Throws a GatewayError carrying `retryable` and an optional `waitMs` hint. */
  async function attempt(model: string, payload: string): Promise<{ res: Response; text: string }> {
    let res: Response;
    let text: string;
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
        body: payload,
        signal,
      });
      text = await res.text();
    } catch (e) {
      const timedOut = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
      const msg = timedOut ? `request timed out after ${timeoutMs} ms` : (e as Error).message;
      throw Object.assign(new GatewayError(`gateway request failed: ${msg}`), { retryable: true });
    }
    if (!res.ok) {
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {}
      const detail = body?.error?.message ?? text.slice(0, 200);
      throw Object.assign(new GatewayError(`gateway returned ${res.status} for model "${model}": ${detail}`, res.status), {
        retryable: isRetryableStatus(res.status),
        waitMs: res.status === 429 ? retryAfterMs(res.headers.get("retry-after")) : undefined,
      });
    }
    return { res, text };
  }

  return {
    async complete({ model, messages, params = {} }) {
      // Checked here too, and not only in requests: params also come from stored runs.
      const unknown = unknownParams(params);
      if (unknown.length) throw new GatewayError(unknownParamsMessage(unknown));
      const payload = JSON.stringify({ ...params, model, messages, stream: false });
      let result: { res: Response; text: string } | undefined;
      for (let n = 1; ; n++) {
        try {
          result = await attempt(model, payload);
          break;
        } catch (e) {
          const err = e as GatewayError & { retryable?: boolean; waitMs?: number };
          if (!err.retryable) throw err;
          if (n >= MAX_ATTEMPTS) {
            throw new GatewayError(`${err.message} (gave up after ${n} attempts)`, err.status);
          }
          const backoff = Math.random() * baseDelay * 2 ** (n - 1);
          await sleep(Math.min(maxDelay, err.waitMs ?? backoff));
        }
      }
      const { res, text } = result;
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {}
      const content = body?.choices?.[0]?.message?.content;
      if (typeof content !== "string") throw new GatewayError(`gateway response for model "${model}" has no message content`, res.status);
      const cost = responseCost(res.headers.get("x-litellm-response-cost"), body.usage?.cost);
      return {
        content,
        model: typeof body.model === "string" && body.model ? body.model : model,
        usage: {
          promptTokens: Number(body.usage?.prompt_tokens ?? 0),
          completionTokens: Number(body.usage?.completion_tokens ?? 0),
          totalTokens: Number(body.usage?.total_tokens ?? 0),
        },
        cost,
      };
    },
  };
}

/**
 * USD cost of one call: LiteLLM's `x-litellm-response-cost` header, else OpenRouter's `usage.cost` in the body
 * (credits, 1 credit = 1 USD; what the account is charged). Null when neither is a number.
 */
function responseCost(header: string | null, bodyCost: unknown): number | null {
  if (header !== null && header.trim() !== "" && Number.isFinite(Number(header))) return Number(header);
  return typeof bodyCost === "number" && Number.isFinite(bodyCost) ? bodyCost : null;
}

/**
 * Model ids the gateway offers (OpenAI `GET /v1/models`, see `gatewayUrl`), sorted. One attempt, no retries:
 * it only feeds the model pickers, and a failure there is shown rather than waited out.
 */
export async function listModels(opts: Pick<GatewayClientOptions, "baseUrl" | "apiKey" | "timeoutMs">): Promise<string[]> {
  const url = gatewayUrl(opts.baseUrl, "models");
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
      signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 15_000)),
    });
    text = await res.text();
  } catch (e) {
    throw new GatewayError(`listing gateway models failed: ${(e as Error).message}`);
  }
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new GatewayError(`gateway returned ${res.status} listing models: ${body?.error?.message ?? text.slice(0, 200)}`, res.status);
  if (!Array.isArray(body?.data)) throw new GatewayError("gateway model list has no data array", res.status);
  const ids = body.data.map((m: any) => m?.id).filter((id: unknown): id is string => typeof id === "string" && id !== "");
  return [...new Set<string>(ids)].sort((a, b) => a.localeCompare(b));
}
