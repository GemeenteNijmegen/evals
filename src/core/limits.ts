/**
 * Limits on what one request can ask for (no Node imports: the web bundle uses them too). They apply when something is
 * saved or started, not when it is read: runs and content stored before a limit existed stay readable.
 */
import { fieldError, type FieldErrors } from "./errors.ts";

/** User turns in a conversation. Also a hard stop while playing, whatever the scenario says. */
export const MAX_TURNS = 10;
/** Criteria in a rubric. */
export const MAX_CRITERIA = 50;
/** Conversations one request can start: scenarios x samples, both runs of a comparison counted. */
export const MAX_CONVERSATIONS = 100;
/** Characters in the id of a scenario, prompt family or version. Store keys are built from ids and have a maximum length. */
export const MAX_ID_LENGTH = 64;
/** Characters in the description of a prompt family and in the notes of a version. */
export const MAX_NOTE_LENGTH = 2000;

export const tooLong = (max: number) => fieldError("too_big", `must be at most ${max} characters`, { max, origin: "string" });

/** Field errors of a scenario (not validated yet) that is over a limit. */
export function scenarioLimitErrors(input: unknown): FieldErrors {
  const errors: FieldErrors = {};
  const s = (input ?? {}) as { user?: { maxTurns?: unknown } | null; rubric?: unknown };
  if (typeof s.user?.maxTurns === "number" && s.user.maxTurns > MAX_TURNS) {
    errors["user.maxTurns"] = fieldError("too_big", `must be at most ${MAX_TURNS}`, { max: MAX_TURNS, origin: "number" });
  }
  if (Array.isArray(s.rubric) && s.rubric.length > MAX_CRITERIA) {
    errors.rubric = fieldError("too_big", `can have at most ${MAX_CRITERIA} criteria`, { max: MAX_CRITERIA, origin: "array" });
  }
  return errors;
}
