import type { ApiErrorBody, ErrorInfo, ErrorParams, FieldError, ValidationBody } from "../../src/core/errors.ts";
import { getLocale, t, type Locale } from "./i18n/index.ts";
import type { CreateRunInput, RunDetailView, RunSummaryView } from "../../src/core/run-types.ts";
import type { Comparison } from "../../src/core/compare.ts";
import type { NextResponse, Reveal, ReviewRecord } from "../../src/core/reviews.ts";
import type { Scorecard } from "../../src/core/scorecard.ts";
import type { TryItResult } from "../../src/core/try-it.ts";
import type { PromptFamilyResponse, PromptsResponse, PromptVersionResponse, Scenario, ScenarioResponse, ScenariosResponse } from "../../src/core/schema.ts";

/** Field errors as the views show them: dotted field path to message text, already translated. */
export type FieldErrors = Record<string, string>;

/**
 * Thrown for 422 responses; `errors` is keyed by dotted field path and holds translated text (translated
 * when the error is created, in the language active then).
 */
export class ValidationError extends Error {
  errors: FieldErrors;
  constructor(errors: FieldErrors) {
    super("validation failed");
    this.errors = errors;
  }
}

/**
 * The text for a server error: the catalog message for its code (`t().errors.codes`), or the server's English
 * `message` when the client has no translation for the code.
 */
export function describeError(e: ErrorInfo, message: string, l: Locale = getLocale()): string {
  const fn = (t(l).errors.codes as Record<string, ((p: ErrorParams) => string) | undefined>)[e.code];
  return fn ? fn(e.params ?? {}) : message;
}

/** Translates a 422 `errors` map into a path to text map. Tolerates a plain string entry (older servers). */
function translateFieldErrors(errors: Record<string, FieldError | string>, l: Locale = getLocale()): FieldErrors {
  return Object.fromEntries(Object.entries(errors).map(([path, e]) => [path, typeof e === "string" ? e : describeError(e, e.message, l)]));
}

/**
 * ETags of the files the editors have loaded or saved, by document key ("scenario:<id>", "family:<id>",
 * "version:<family>/<version>"). A save sends the stored one as `If-Match`, so a file someone else changed in the
 * meantime answers 409 edit_conflict instead of being overwritten.
 */
const etags = new Map<string, string>();

/** The `etags` key of each kind of document; `tracked` says a call remembers the response's ETag and sends the remembered one. */
const etagKey = {
  scenario: (id: string) => `scenario:${id}`,
  family: (id: string) => `family:${id}`,
  version: (family: string, version: string) => `version:${family}/${version}`,
};
const tracked = (key: string): Validators => ({ remember: key, match: key });

/** A scenario as the editor sends it: the server validates the rest. */
export type ScenarioDraft = Pick<Scenario, "id"> & Record<string, unknown>;

interface Validators {
  /** Remember the response's ETag under this key. */
  remember?: string;
  /** Send the key's remembered ETag as If-Match. */
  match?: string;
}

/** Thrown when a review was submitted for a pair someone else already reviewed; `next` is the queue's next pair. */
export class AlreadyReviewedError extends Error {
  next: NextResponse;
  constructor(message: string, next: NextResponse) {
    super(message);
    this.next = next;
  }
}

/** The session's CSRF token (auth mode only), fetched once from `/api/me`; every write sends it. */
let csrfToken: Promise<string | undefined> | undefined;

async function call<T>(method: string, url: string, body?: unknown, v: Validators = {}): Promise<T> {
  const ifMatch = v.match ? etags.get(v.match) : undefined;
  const write = method !== "GET" && method !== "HEAD";
  const token = write ? await (csrfToken ??= call<Me>("GET", "/api/me").then((me) => me.csrfToken)) : undefined;
  const res = await fetch(url, {
    method,
    headers: {
      // Writes are always JSON (the server rejects other content types), even without a body.
      ...(write || body !== undefined ? { "content-type": "application/json" } : {}),
      ...(ifMatch ? { "if-match": ifMatch } : {}),
      ...(token ? { "x-csrf-token": token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const etag = res.headers.get("etag");
  if (v.remember && res.ok && etag) etags.set(v.remember, etag);
  if (res.status === 401) {
    signIn();
    throw new Error(describeError({ code: "unauthenticated" }, "sign in to continue"));
  }
  if (res.status === 422) {
    const json = (await res.json()) as Partial<ValidationBody> & Partial<ApiErrorBody>;
    if (json.errors) throw new ValidationError(translateFieldErrors(json.errors));
    // A 422 without field errors (e.g. different scenarios) is an ordinary error.
    throw new Error(json.error ? describeError(json.error, json.message ?? "") : `${method} ${url}: ${res.status}`);
  }
  if (!res.ok) {
    let msg = `${method} ${url}: ${res.status}`;
    try {
      const json = (await res.json()) as Partial<ApiErrorBody> & { next?: NextResponse };
      if (json.error?.code === "already_reviewed" && json.next) throw new AlreadyReviewedError(describeError(json.error, json.message ?? msg), json.next);
      if (json.error) msg = describeError(json.error, json.message ?? msg);
    } catch (e) {
      if (e instanceof AlreadyReviewedError) throw e;
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

/** Sends the browser to the login, which returns it to the page it was on (path, query and hash route). */
function signIn(): void {
  location.assign(`/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
}

/** The signed-in user; `csrfToken` is present in auth mode only (local mode has no login). */
export interface Me {
  id: string;
  name: string;
  /** The `preferred_username` claim; null when the IdP sent none. */
  username: string | null;
  email: string | null;
  csrfToken?: string;
}

export const api = {
  /** Ends the session; the result says where to send the browser next (the signed-out page, or the IdP). */
  logout: () => call<{ redirectTo: string }>("POST", "/auth/logout"),
  me: () => call<Me>("GET", "/api/me"),
  runs: () => call<{ runs: RunSummaryView[]; invalid: { file: string; errors: string[] }[] }>("GET", "/api/runs"),
  run: (id: string) => call<RunDetailView>("GET", `/api/runs/${id}`),
  /** `baseline`: a run id; "none" for candidate-only; omit to use the candidate's stored baseline. */
  scorecard: (candidate: string, baseline?: string) =>
    call<Scorecard>("GET", `/api/scorecard?candidate=${candidate}${baseline === undefined ? "" : `&baseline=${encodeURIComponent(baseline)}`}`),
  compare: (a: string, b: string) => call<Comparison>("GET", `/api/compare?a=${a}&b=${b}`),
  reviewNext: (candidate: string, baseline: string) => call<NextResponse>("GET", `/api/review/next?candidate=${candidate}&baseline=${baseline}`),
  submitReview: (body: unknown) => call<Reveal>("POST", "/api/review", body),
  reviews: (candidate: string, baseline: string) => call<{ reviews: ReviewRecord[] }>("GET", `/api/reviews?candidate=${candidate}&baseline=${baseline}`),
  retryFailed: (id: string) => call<{ retried: number }>("POST", `/api/runs/${id}/retry-failed`),
  cancelRun: (id: string) => call<{ cancelled: true }>("POST", `/api/runs/${id}/cancel`),
  createRun: (input: CreateRunInput) => call<{ id: string; baselineId: string | null }>("POST", "/api/runs", input),
  /** `roles`: simulator / judge model; empty or omitted means the .env default. */
  tryIt: (scenario: unknown, model: string, params: unknown, version?: string, roles: { simulatorModel?: string; judgeModel?: string } = {}) =>
    call<TryItResult>("POST", "/api/try", {
      scenario,
      model,
      params,
      ...(version ? { version } : {}),
      ...(roles.simulatorModel?.trim() ? { simulatorModel: roles.simulatorModel.trim() } : {}),
      ...(roles.judgeModel?.trim() ? { judgeModel: roles.judgeModel.trim() } : {}),
    }),
  scenarios: () => call<ScenariosResponse>("GET", "/api/scenarios"),
  scenario: (id: string) => call<ScenarioResponse>("GET", `/api/scenarios/${encodeURIComponent(id)}`, undefined, { remember: etagKey.scenario(id) }),
  createScenario: (s: ScenarioDraft) => call<Scenario>("POST", "/api/scenarios", s, { remember: etagKey.scenario(s.id) }),
  updateScenario: (id: string, s: ScenarioDraft) => call<Scenario>("PUT", `/api/scenarios/${encodeURIComponent(id)}`, s, tracked(etagKey.scenario(id))),
  prompts: () => call<PromptsResponse>("GET", "/api/prompts"),
  family: (id: string) => call<PromptFamilyResponse>("GET", `/api/prompts/${encodeURIComponent(id)}`, undefined, { remember: etagKey.family(id) }),
  createFamily: (body: { id: string; title: string; category: string; description: string; content: string }) => call<{ id: string }>("POST", "/api/prompts", body, { remember: etagKey.family(body.id) }),
  updateFamily: (id: string, body: { title: string; description: string; category: string }) => call<PromptFamilyResponse>("PUT", `/api/prompts/${encodeURIComponent(id)}`, body, tracked(etagKey.family(id))),
  makeCurrent: (id: string, version: string) => call<PromptFamilyResponse>("PUT", `/api/prompts/${encodeURIComponent(id)}/current`, { version }, tracked(etagKey.family(id))),
  createVersion: (family: string, body: { id: string; from: string; notes: string }) => call<{ id: string }>("POST", `/api/prompts/${encodeURIComponent(family)}/versions`, body, tracked(etagKey.family(family))),
  version: (family: string, version: string) => call<PromptVersionResponse>("GET", `/api/prompts/${encodeURIComponent(family)}/versions/${encodeURIComponent(version)}`, undefined, { remember: etagKey.version(family, version) }),
  updateVersion: (family: string, version: string, content: string) => call<PromptVersionResponse>("PUT", `/api/prompts/${encodeURIComponent(family)}/versions/${encodeURIComponent(version)}`, { content }, tracked(etagKey.version(family, version))),
};
