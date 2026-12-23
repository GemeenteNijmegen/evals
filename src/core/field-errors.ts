import { fieldError, type ErrorCode, type ErrorParams, type FieldErrors } from "./errors.ts";

/** The part of a zod issue this module reads (zod v4 issues carry more; `params` is what custom issues attach). */
export interface ZodIssueLike {
  code: string;
  path: PropertyKey[];
  message: string;
}

const valueAt = (input: unknown, path: PropertyKey[]): unknown => {
  let v = input;
  for (const k of path) {
    if (v === null || typeof v !== "object") return undefined;
    v = (v as Record<PropertyKey, unknown>)[k];
  }
  return v;
};

const isCode = (v: unknown): v is ErrorCode => typeof v === "string";

/**
 * Turns zod issues into coded field errors, keyed by dotted path; the first issue per path wins.
 *
 * - Custom issues (`ctx.addIssue({ code: "custom", params: { code: "duplicate_version_id", id } })`, see
 *   `customIssue` in schema.ts) carry their error code in `params.code`; the other `params` become the error params.
 * - A slug regex mismatch is `invalid_slug` (the schema uses `regex` only for slugs).
 * - A missing value, or an empty string, is `required`; a wrong type is `invalid_type` with `expected`.
 * - `too_small` / `too_big` carry `min` / `max` and the `origin` (string, array, number).
 * - Anything else (unknown keys, bad enum value, ...) is `invalid_value`.
 * `input` is the value that was validated: it tells "missing" from "wrong type".
 */
export function fieldErrorsFromZod(issues: readonly ZodIssueLike[], input: unknown): FieldErrors {
  const out: FieldErrors = {};
  for (const i of issues) {
    const key = i.path.join(".");
    out[key] ??= toFieldError(i, input);
  }
  return out;
}

function toFieldError(issue: ZodIssueLike, input: unknown) {
  const i = issue as ZodIssueLike & { params?: Record<string, unknown>; [k: string]: unknown };
  if (i.code === "custom" && i.params && isCode(i.params.code)) {
    const { code, ...rest } = i.params;
    return fieldError(code, i.message, Object.keys(rest).length ? (rest as ErrorParams) : undefined);
  }
  switch (i.code) {
    case "invalid_type": {
      if (valueAt(input, i.path) === undefined) return fieldError("required", i.message);
      return fieldError("invalid_type", i.message, { expected: String(i.expected) });
    }
    case "too_small": {
      const origin = String(i.origin);
      if (origin === "string" && Number(i.minimum) <= 1) return fieldError("required", i.message);
      return fieldError("too_small", i.message, { min: Number(i.minimum), origin });
    }
    case "too_big":
      return fieldError("too_big", i.message, { max: Number(i.maximum), origin: String(i.origin) });
    case "invalid_format":
      if (i.format === "regex") return fieldError("invalid_slug", i.message);
      return fieldError("invalid_value", i.message);
    default:
      return fieldError("invalid_value", i.message);
  }
}
