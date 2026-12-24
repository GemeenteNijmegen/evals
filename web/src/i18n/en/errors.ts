import type { ErrorCode, ErrorParams, Subject } from "../../../../src/core/errors.ts";

/**
 * Messages for the server's error codes (src/core/errors.ts). `web/src/api.ts` looks a code up in `codes` and
 * falls back to the server's English `message` for a code that is not here.
 * Request-level errors are sentences; field errors are fragments shown next to the field ("must be ...").
 */
const str = (v: ErrorParams[string] | undefined): string => (v === undefined ? "" : String(v));

const subjects = {
  scenario: "Scenario",
  prompt: "Prompt family",
  version: "Prompt version",
  run: "Run",
  candidate: "Candidate run",
  baseline: "Baseline run",
  conversation: "Conversation",
  pair: "Pair",
  route: "Page",
} satisfies Record<Subject, string>;

export const errors = {
  /** What a `not_found` / `already_exists` is about. */
  subjects,

  codes: {
    // whole-request errors
    bad_request: () => "The request is not valid.",
    invalid_body: () => "The request body is not valid.",
    not_found: (p) => `${subjects[p.what as Subject] ?? "Item"} not found.`,
    already_exists: (p) => `${subjects[p.what as Subject] ?? "Item"} already exists.`,
    run_running: () => "The run is still running.",
    run_has_no_failures: () => "The run has no failed conversations.",
    run_cancelled: () => "The run was cancelled.",
    run_not_running: () => "The run has already finished.",
    already_reviewed: () => "This pair has already been reviewed.",
    edit_conflict: () => "This was changed by someone else since you opened it. Reload the page and make your edit again.",
    same_run: () => "Candidate and baseline must be different runs.",
    incomparable_runs: (p) =>
      `These runs cannot be compared: ${[
        p.simulator !== undefined && `the simulated user model differs (${str(p.simulator)})`,
        p.judge !== undefined && `the judge model differs (${str(p.judge)})`,
      ]
        .filter(Boolean)
        .join("; ")}.`,
    different_scenarios: (p) => `These conversations are of different scenarios (${str(p.a)} and ${str(p.b)}).`,
    gateway_error: (p) => `The gateway returned an error: ${str(p.detail)}`,
    config_error: (p) => `Configuration problem: ${str(p.detail)}`,
    host_not_allowed: () => "This address is not allowed. Open the app at http://localhost.",
    queue_error: (p) => `The work queue is unavailable, so nothing was started: ${str(p.detail)}`,
    if_match_required: () => "Saving needs the version you loaded. Reload the page and make your edit again.",
    unauthenticated: () => "You are signed out. Signing in again...",
    csrf_failed: () => "Your request was rejected as a security precaution. Reload the page and try again.",
    internal_error: () => "Something went wrong on the server.",

    // field errors
    required: () => "is required",
    too_small: (p) => (p.origin === "array" ? `needs at least ${str(p.min)}` : p.origin === "string" ? `must be at least ${str(p.min)} characters` : `must be at least ${str(p.min)}`),
    too_big: (p) => (p.origin === "array" ? `can have at most ${str(p.max)}` : p.origin === "string" ? `must be at most ${str(p.max)} characters` : `must be at most ${str(p.max)}`),
    invalid_type: (p) =>
      ({ string: "must be text", number: "must be a number", object: "must be a JSON object", array: "must be a list" })[str(p.expected)] ?? "has the wrong type",
    invalid_value: (p) => (p.min !== undefined && p.max !== undefined ? `must be a whole number from ${str(p.min)} to ${str(p.max)}` : "is not a valid value"),
    invalid_slug: () => "must be lowercase letters, digits and dashes",
    duplicate_version_id: (p) => `duplicate version id "${str(p.id)}"`,
    duplicate_criterion_id: (p) => `duplicate criterion id "${str(p.id)}"`,
    too_many_opening_turns: (p) => `has more opening turns than the maximum number of turns (${str(p.max)})`,
    check_text_or_pattern: () => "must have exactly one of text or pattern",
    invalid_pattern: () => "is not a valid regular expression",
    pattern_matches_empty: () => "must not match the empty string (it would match every reply)",
    pattern_too_complex: (p) => `is too complex: make it simpler, with at most ${p.max} characters and no quantifier inside a quantified group`,
    unknown_params: (p) => `has unknown parameters: ${p.names}. You can use ${p.allowed}`,
    too_many_conversations: (p) => `would play ${p.count} conversations. The maximum is ${p.max}: use fewer samples or pick a category`,
    stop_on_fail_needs_per_reply_check: () => "is only possible with a check that does not contain text or limits words",
    id_immutable: () => "cannot be changed",
    unknown_prompt_family: (p) => `prompt family "${str(p.family)}" does not exist`,
    unknown_version: (p) => (p.family === undefined ? `version "${str(p.version)}" does not exist` : `version "${str(p.version)}" does not exist in prompt family "${str(p.family)}"`),
    unknown_run: () => "run does not exist",
    unknown_criterion: () => "is not a judged criterion of that conversation",
    current_version: (p) => `version "${str(p.version)}" is the current version; the version under test must differ`,
    no_scenarios: (p) =>
      p.family !== undefined
        ? `no scenarios${p.category !== undefined ? ` in category "${str(p.category)}"` : ""} use prompt family "${str(p.family)}"`
        : p.category !== undefined
          ? `no scenarios in category "${str(p.category)}"`
          : "there are no scenarios to run",
    role_model_missing: (p) => `choose a ${p.role === "judge" ? "judge" : "simulated user"} model`,
    compare_version_without_prompt: () => "only valid together with a prompt version",
    compare_version_with_baseline: () => "cannot be combined with a baseline run",
    compare_version_same: () => "must differ from the version under test",
    duplicate_correction: () => "duplicate correction",
    check_verdict_not_correctable: () => "a check verdict cannot be corrected",
  } satisfies Record<ErrorCode, (p: ErrorParams) => string>,
};
