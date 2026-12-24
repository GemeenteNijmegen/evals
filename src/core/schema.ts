import { z } from "zod";
import { firstMatch, RegexTimeoutError } from "./bounded-regex.ts";
import type { ErrorCode, ErrorParams } from "./errors.ts";

/**
 * Adds a custom zod issue that carries an error code. The code travels in the issue's `params`, where
 * `fieldErrorsFromZod` (field-errors.ts) reads it; `message` stays the English text.
 */
function customIssue(ctx: z.RefinementCtx, path: (string | number)[], code: ErrorCode, message: string, params: ErrorParams = {}): void {
  ctx.addIssue({ code: "custom", path, message, params: { code, ...params } });
}

const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "must be lowercase letters, digits and dashes");

export const promptIdSchema = slug;

/** `prompts/<family>/prompt.yaml`. `versions` lists version ids oldest first; files missing from it are still versions. */
export const promptManifestSchema = z
  .strictObject({
    title: z.string().trim().min(1),
    description: z.string().trim().optional(),
    category: slug,
    current: slug,
    versions: z.array(z.strictObject({ id: slug, notes: z.string().trim().min(1).optional() })).default([]),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    m.versions.forEach((v, i) => {
      if (seen.has(v.id)) customIssue(ctx, ["versions", i, "id"], "duplicate_version_id", `duplicate version id "${v.id}"`, { id: v.id });
      seen.add(v.id);
    });
  });

export const MAX_PATTERN_LENGTH = 200;

/**
 * A cheap guard against catastrophic backtracking, not a proof of safety: true for a pattern that is too long
 * or has a quantified group that itself contains a quantifier, like `(a+)+`, `(\\w+\\s?)*` or `(x*){2,}`.
 * What it misses is stopped while matching, by the time limit in bounded-regex.ts.
 */
export function isComplexPattern(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return true;
  const groups: boolean[] = []; // per open group: does it contain a quantifier?
  let inClass = false;
  /** Length of an unbounded-looking quantifier at i (`*`, `+`, `{n}`, `{n,}`, `{n,m}`), else 0. */
  const quantifierAt = (i: number): number => {
    if (pattern[i] === "*" || pattern[i] === "+") return 1;
    return /^\{\d+(,\d*)?\}/.exec(pattern.slice(i))?.[0].length ?? 0;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") i++;
    else if (inClass) inClass = ch !== "]";
    else if (ch === "[") inClass = true;
    else if (ch === "(") groups.push(false);
    else if (ch === ")") {
      const inner = groups.pop() ?? false;
      const outer = quantifierAt(i + 1) > 0;
      if (inner && outer) return true;
      if (groups.length && (inner || outer)) groups[groups.length - 1] = true;
    } else {
      const q = quantifierAt(i);
      if (q) {
        if (groups.length) groups[groups.length - 1] = true;
        i += q - 1;
      }
    }
  }
  return false;
}

const textCheckSchema = (type: "contains" | "notContains") =>
  z
    .strictObject({
      type: z.literal(type),
      text: z.string().min(1).optional(),
      pattern: z.string().min(1).optional(),
      ignoreCase: z.boolean().default(false),
    })
    .superRefine((c, ctx) => {
      if ((c.text === undefined) === (c.pattern === undefined)) {
        customIssue(ctx, [], "check_text_or_pattern", "give exactly one of text or pattern");
      } else if (c.pattern !== undefined) {
        let re: RegExp | undefined;
        try {
          re = new RegExp(c.pattern, c.ignoreCase ? "i" : "");
        } catch (e) {
          customIssue(ctx, ["pattern"], "invalid_pattern", `invalid regular expression: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (!re) return;
        const tooComplex = () =>
          customIssue(ctx, ["pattern"], "pattern_too_complex", `pattern is too complex: at most ${MAX_PATTERN_LENGTH} characters and no quantifier inside a quantified group`, { max: MAX_PATTERN_LENGTH });
        if (isComplexPattern(c.pattern)) return tooComplex();
        try {
          if (firstMatch(re, "", { emptyToo: true }) !== undefined) customIssue(ctx, ["pattern"], "pattern_matches_empty", "pattern matches the empty string");
        } catch (e) {
          if (!(e instanceof RegexTimeoutError)) throw e;
          tooComplex();
        }
      }
    });

/** A deterministic check that grades a criterion instead of the judge (see checks.ts). */
export const checkSchema = z.discriminatedUnion("type", [
  textCheckSchema("contains"),
  textCheckSchema("notContains"),
  z.strictObject({ type: z.literal("maxWords"), max: z.number().int().min(1) }),
]);

export const rubricCriterionSchema = z
  .strictObject({
    id: slug,
    criterion: z.string().trim().min(1),
    critical: z.boolean().default(false),
    check: checkSchema.optional(),
    /** Only with a per-reply check; absent means false (no default, so existing scenario hashes stay the same). */
    stopOnFail: z.boolean().optional(),
  })
  .superRefine((c, ctx) => {
    if (c.stopOnFail && (c.check === undefined || c.check.type === "contains")) {
      customIssue(ctx, ["stopOnFail"], "stop_on_fail_needs_per_reply_check", "stop on fail needs a notContains or maxWords check");
    }
  });

export const scenarioSchema = z
  .strictObject({
    id: slug,
    title: z.string().trim().min(1),
    category: slug,
    systemPrompt: slug,
    user: z.strictObject({
      persona: z.string().trim().min(1),
      goal: z.string().trim().min(1),
      opening: z.array(z.string().trim().min(1)).default([]),
      maxTurns: z.number().int().min(1),
    }),
    rubric: z.array(rubricCriterionSchema).min(1),
  })
  .superRefine((s, ctx) => {
    if (s.user.opening.length > s.user.maxTurns) {
      customIssue(ctx, ["user", "opening"], "too_many_opening_turns", "more opening turns than maxTurns", { max: s.user.maxTurns });
    }
    const seen = new Set<string>();
    s.rubric.forEach((c, i) => {
      if (seen.has(c.id)) customIssue(ctx, ["rubric", i, "id"], "duplicate_criterion_id", `duplicate criterion id "${c.id}"`, { id: c.id });
      seen.add(c.id);
    });
  });

export type RubricCriterion = z.infer<typeof rubricCriterionSchema>;
export type Scenario = z.infer<typeof scenarioSchema>;

/** Wire types shared by server and UI (type-only imports in the UI). */
export interface ScenarioSummary {
  id: string;
  title: string;
  category: string;
  systemPrompt: string;
}
export interface InvalidFile {
  file: string;
  errors: string[];
}
export interface ScenariosResponse {
  scenarios: ScenarioSummary[];
  invalid: InvalidFile[];
}

/** A prompt family as read from its folder: manifest fields plus its versions, in display order (oldest first). */
export interface PromptFamily {
  id: string;
  title: string;
  description?: string;
  category: string;
  current: string;
  versions: { id: string; notes?: string }[];
}
/** A user as shown next to a record: the id, and the name (null when the user blob is gone; the UI says "Unknown user"). */
export interface PersonRef {
  id: string;
  name: string | null;
}
/** A scenario as `GET /api/scenarios/:id` returns it: the scenario plus who last saved it (absent when not recorded). */
export type ScenarioResponse = Scenario & { updatedBy?: PersonRef; updatedAt?: string };
/** A family in the prompts list. */
export interface PromptFamilySummary extends PromptFamily {
  scenarioCount: number;
}
export interface PromptsResponse {
  /** Family ids. */
  prompts: string[];
  families: PromptFamilySummary[];
  invalid: InvalidFile[];
}
/** One family page: versions in manifest order (oldest first) with how many runs played each. */
export interface PromptFamilyResponse extends PromptFamily {
  /** Who made the current version current and when; absent when not recorded (hand-made files). */
  currentBy?: PersonRef;
  currentAt?: string;
  scenarioCount: number;
  versions: { id: string; notes?: string; runCount: number }[];
  /** The id "New version" suggests. */
  nextVersionId: string;
}
/** One version's text and where it stands. `used`: at least one run played it. */
export interface PromptVersionResponse {
  family: string;
  id: string;
  content: string;
  notes?: string;
  /** Who last saved this version and when; absent when not recorded. */
  updatedBy?: PersonRef;
  updatedAt?: string;
  current: boolean;
  runCount: number;
  used: boolean;
}
/** Body of a 422 response: errors keyed by dotted field path (see errors.ts). */
export type { ValidationBody as ValidationErrorResponse } from "./errors.ts";
