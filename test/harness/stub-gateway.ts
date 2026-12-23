import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Stub OpenAI-compatible gateway (POST /v1/chat/completions, GET /v1/models; other paths 404).
 *
 * Replies are scripted per model alias, so give each role (model under test,
 * simulator, judge) its own alias in the app config and script them separately:
 *
 *   const gw = await startStubGateway();
 *   gw.script("judge-model", [{ content: "..." }, { status: 503 }]);  // consumed in order
 *   gw.fallback("sim-model", { content: "ok" });                      // used once the queue is empty
 *   gw.requests / gw.requestsFor("judge-model")                       // recorded {model, messages, body, headers}
 *   gw.models = ["a", "b"]; gw.modelsStatus = 500                     // what GET /v1/models answers
 *                                    (default: every alias scripted or given a fallback so far; status 200)
 *   await gw.close();
 *
 * A Reply is a string (content) or an object with any of: content, model (reported
 * model, default = requested), usage, cost (sent as x-litellm-response-cost),
 * headers, status (non-2xx sends an error body), delayMs, rawBody (sent verbatim,
 * e.g. malformed output). With nothing scripted the stub answers 500.
 */
export interface Reply {
  content?: string;
  model?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; [extra: string]: unknown };
  cost?: number;
  headers?: Record<string, string>;
  status?: number;
  delayMs?: number;
  rawBody?: string;
}

export interface RecordedRequest {
  model: string;
  messages: { role: string; content: string }[];
  body: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
}

export interface StubGateway {
  baseUrl: string;
  requests: RecordedRequest[];
  /** Highest number of requests being handled at the same moment since start/reset. */
  maxInFlight: number;
  requestsFor(model: string): RecordedRequest[];
  /** Model ids GET /v1/models lists; null (the default) lists every alias scripted or given a fallback. */
  models: string[] | null;
  /** Status GET /models answers with (default 200); non-2xx sends an error body. */
  modelsStatus: number;
  script(model: string, replies: (Reply | string)[]): void;
  fallback(model: string, reply: Reply | string): void;
  reset(): void;
  close(): Promise<void>;
}

export async function startStubGateway(): Promise<StubGateway> {
  const queues = new Map<string, (Reply | string)[]>();
  const fallbacks = new Map<string, Reply | string>();
  const requests: RecordedRequest[] = [];
  let inFlight = 0;
  const stats = { maxInFlight: 0 };
  const list = { models: null as string[] | null, status: 200 };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      if (req.method === "GET" && /^\/v1\/models$/.test(req.url ?? "")) {
        const ok = list.status < 400;
        const body = ok ? { object: "list", data: (list.models ?? [...new Set([...queues.keys(), ...fallbacks.keys()])]).map((id) => ({ id, object: "model", owned_by: "stub" })) } : { error: { message: `stub error ${list.status}` } };
        res.writeHead(list.status, { "content-type": "application/json" }).end(JSON.stringify(body));
        return;
      }
      if (req.method !== "POST" || !/^\/v1\/chat\/completions$/.test(req.url ?? "")) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      const model = String(body.model ?? "");
      inFlight++;
      stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
      requests.push({ model, messages: (body.messages as RecordedRequest["messages"]) ?? [], body, headers: req.headers });

      const next = queues.get(model)?.shift() ?? fallbacks.get(model);
      const reply: Reply = typeof next === "string" ? { content: next } : (next ?? { status: 500 });
      if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));

      const headers: Record<string, string> = { "content-type": "application/json", ...reply.headers };
      if (reply.cost !== undefined) headers["x-litellm-response-cost"] = String(reply.cost);
      const status = reply.status ?? 200;
      const payload =
        reply.rawBody ??
        (status >= 400
          ? JSON.stringify({ error: { message: `stub error ${status}` } })
          : JSON.stringify({
              id: "stub",
              object: "chat.completion",
              model: reply.model ?? model,
              choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: reply.content ?? "" } }],
              usage: reply.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }));
      inFlight--;
      res.writeHead(status, headers).end(payload);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    get maxInFlight() {
      return stats.maxInFlight;
    },
    get models() {
      return list.models;
    },
    set models(v) {
      list.models = v;
    },
    get modelsStatus() {
      return list.status;
    },
    set modelsStatus(v) {
      list.status = v;
    },
    requestsFor: (model) => requests.filter((r) => r.model === model),
    script: (model, replies) => void queues.set(model, [...(queues.get(model) ?? []), ...replies]),
    fallback: (model, reply) => void fallbacks.set(model, reply),
    reset() {
      queues.clear();
      fallbacks.clear();
      requests.length = 0;
      stats.maxInFlight = 0;
      list.models = null;
      list.status = 200;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
