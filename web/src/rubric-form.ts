import type { RubricCriterion } from "../../src/core/schema.ts";

export type CheckType = "contains" | "notContains" | "maxWords";

/** One rubric criterion as the editor holds it. Check fields are kept while switching so nothing typed is lost; the payload only carries what applies. */
export interface CriterionForm {
  id: string;
  criterion: string;
  critical: boolean;
  idTouched: boolean;
  graded: "judge" | "check";
  checkType: CheckType;
  matchMode: "text" | "pattern";
  matchValue: string;
  ignoreCase: boolean;
  /** Kept as typed; empty stays empty so the server reports it. */
  max: string;
  stopOnFail: boolean;
}

export const blankCriterion = (): CriterionForm => ({ ...criterionToForm({ id: "", criterion: "", critical: false }), idTouched: false });
/** The rubric of a new scenario: one blank criterion whose id follows its text, like criteria added later. */
export const newRubric = (): CriterionForm[] => [blankCriterion()];

/** A criterion id from its text: lowercase words joined by dashes, at most five. */
export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 5)
    .join("-");

/** Sets a criterion's text; its id follows until someone edits the id itself. */
export function setCriterionText(c: CriterionForm, text: string): void {
  c.criterion = text;
  if (!c.idTouched) c.id = slugify(text);
}
/** Stop on fail only exists for per-reply checks. */
export const canStopOnFail = (c: Pick<CriterionForm, "graded" | "checkType">) => c.graded === "check" && c.checkType !== "contains";

/** Stop on fail is on in the form but cannot apply (a `contains` check): the editor shows it disabled, the payload leaves it out. */
export const stopOnFailBlocked = (c: Pick<CriterionForm, "graded" | "checkType" | "stopOnFail">) => c.graded === "check" && c.checkType === "contains" && c.stopOnFail;

export function criterionToForm(c: RubricCriterion): CriterionForm {
  const base = { id: c.id, criterion: c.criterion, critical: c.critical, idTouched: true, stopOnFail: c.stopOnFail ?? false };
  const none = { graded: "judge" as const, checkType: "notContains" as CheckType, matchMode: "text" as const, matchValue: "", ignoreCase: false, max: "" };
  const k = c.check;
  if (!k) return { ...base, ...none };
  if (k.type === "maxWords") return { ...base, ...none, graded: "check", checkType: "maxWords", max: String(k.max) };
  return {
    ...base,
    ...none,
    graded: "check",
    checkType: k.type,
    matchMode: k.pattern !== undefined ? "pattern" : "text",
    matchValue: k.pattern ?? k.text ?? "",
    ignoreCase: k.ignoreCase,
  };
}

/** The payload for one criterion: `check`/`stopOnFail` only when set, `ignoreCase` only when true. */
export function criterionToPayload(f: CriterionForm): Record<string, unknown> {
  const { id, criterion, critical } = f;
  if (f.graded === "judge") return { id, criterion, critical };
  const check =
    f.checkType === "maxWords"
      ? { type: f.checkType, max: f.max.trim() === "" ? undefined : Number(f.max) }
      : { type: f.checkType, [f.matchMode]: f.matchValue, ...(f.ignoreCase ? { ignoreCase: true } : {}) };
  return { id, criterion, critical, check, ...(f.stopOnFail && canStopOnFail(f) ? { stopOnFail: true } : {}) };
}
