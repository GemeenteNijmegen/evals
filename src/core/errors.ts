/**
 * Error contract shared by the server, the CLI and the web bundle (no Node imports here).
 *
 * Every API error carries a machine-readable `code` (plus `params` for the values a translation interpolates)
 * and an English `message`. The message is for the CLI, logs, tests and as the UI fallback for a code the
 * client has no translation for. The client translates by `code`; upstream text in `params.detail` (gateway,
 * queue and config errors) is shown untranslated.
 *
 * Responses:
 * - request errors (400/404/409/422/5xx): `{ error: { code, params? }, message }`, see `ApiErrorBody`
 * - field errors (422):                   `{ errors: { "<dotted.path>": { code, params?, message } } }`, see `ValidationBody`
 */

/** Codes of whole-request errors. */
export const REQUEST_ERROR_CODES = [
  "bad_request", // query-string mistakes the UI never causes
  "invalid_body", // body is not parseable JSON
  "not_found", // params.what: a `Subject`
  "already_exists", // params.what: a `Subject`
  "run_running", // retry-failed on a run that is still running
  "run_has_no_failures", // retry-failed on a run without errored conversations
  "run_cancelled", // retry-failed on a cancelled run
  "run_not_running", // cancel on a run that has finished
  "already_reviewed",
  "edit_conflict", // 409: the file changed since the editor loaded it (If-Match mismatch); reload and edit again
  "same_run", // candidate and baseline are the same run
  "incomparable_runs", // params.simulator / params.judge: "<candidate model> vs <baseline model>" for each role that differs
  "different_scenarios", // params.a / params.b: scenario ids
  "gateway_error", // params.detail: upstream text, never translated
  "config_error", // params.detail: the missing / invalid setting, never translated
  "host_not_allowed", // 403: the Host header is not a loopback name (DNS-rebinding guard)
  "queue_error", // 503: the work queue did not accept the jobs; params.detail: the queue's error text, never translated
  "if_match_required", // 428: a content save without an If-Match header
  "unauthenticated", // 401: auth mode and no valid session; the client sends the browser to /auth/login
  "csrf_failed", // 403: auth mode; a write with a wrong or missing Origin, CSRF token or non-JSON body
  "internal_error",
] as const;

/** Codes of per-field (422) errors. */
export const FIELD_ERROR_CODES = [
  // generic zod issues
  "required",
  "too_small", // params: min, origin ("string" | "array" | "number" | ...)
  "too_big", // params: max, origin
  "invalid_type", // params: expected ("string" | "number" | "object" | "array" | ...)
  "invalid_value",
  // custom schema / store issues
  "invalid_slug",
  "duplicate_version_id", // params: id
  "duplicate_criterion_id", // params: id
  "too_many_opening_turns",
  "check_text_or_pattern", // a text check needs exactly one of text / pattern
  "invalid_pattern", // the pattern is not a valid regular expression
  "pattern_matches_empty", // the pattern matches the empty string (with the check's flags)
  "pattern_too_complex", // the pattern is over 200 characters, has a nested quantifier or takes too long to match
  "stop_on_fail_needs_per_reply_check", // stopOnFail without a notContains / maxWords check
  "id_immutable",
  "unknown_prompt_family", // params: family
  "unknown_version", // params: version, family?
  "unknown_run",
  "unknown_criterion",
  "unknown_params", // params: names, allowed (comma-separated model parameters)
  "too_many_conversations", // params: count, max
  "current_version", // params: version; the version under test must not be the current one
  "no_scenarios", // params: category?, family?
  "role_model_missing", // params: role ("simulator" | "judge"), envVar
  "compare_version_without_prompt",
  "compare_version_with_baseline",
  "compare_version_same",
  "duplicate_correction",
  "check_verdict_not_correctable", // a review correction names a criterion a check graded
] as const;

export const ERROR_CODES = [...REQUEST_ERROR_CODES, ...FIELD_ERROR_CODES] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** What a `not_found` / `already_exists` is about; the client maps each to a noun. */
export type Subject = "scenario" | "prompt" | "version" | "run" | "candidate" | "baseline" | "conversation" | "pair" | "route";

export type ErrorParams = Record<string, string | number | boolean>;

export interface ErrorInfo {
  code: ErrorCode;
  params?: ErrorParams;
}

/** One entry of a 422 `errors` map. */
export interface FieldError extends ErrorInfo {
  message: string;
}

/** Field-level validation errors keyed by dotted path ("user.goal", "rubric.0.criterion"; "" for the root). */
export type FieldErrors = Record<string, FieldError>;

/** Body of every non-422 error response. */
export interface ApiErrorBody {
  error: ErrorInfo;
  message: string;
}

/** Body of a 422 field-validation response. */
export interface ValidationBody {
  errors: FieldErrors;
}

export function fieldError(code: ErrorCode, message: string, params?: ErrorParams): FieldError {
  return params ? { code, params, message } : { code, message };
}

export function apiError(code: ErrorCode, message: string, params?: ErrorParams): ApiErrorBody {
  return { error: params ? { code, params } : { code }, message };
}

/** The English `message` of every field error, for plain-text output (CLI, logs). */
export function fieldMessages(errors: FieldErrors): Record<string, string> {
  return Object.fromEntries(Object.entries(errors).map(([k, e]) => [k, e.message]));
}
