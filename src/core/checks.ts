/**
 * Deterministic checks: grade a rubric criterion without the judge. Pure, no I/O (the web bundle imports only the
 * types). Only assistant replies are looked at; user turns are never checked.
 */

import { firstMatch } from "./bounded-regex.ts";

/** A check as the scenario stores it (after schema defaults). Exactly one of `text` / `pattern` is set on the text checks. */
export type Check =
  | { type: "contains" | "notContains"; text?: string; pattern?: string; ignoreCase: boolean }
  | { type: "maxWords"; max: number };

export type CheckType = Check["type"];

/**
 * Structured outcome of a check, rendered by the client (no prose). `replyIndex` is the 0-based index among the
 * assistant replies (not among all turns). Per check type:
 * - notContains: failing -> first reply with a match (`replyIndex`, `match`); passing -> nothing else.
 * - maxWords:    failing -> first reply over the limit; passing -> the longest reply; `words` is its word count.
 *                No replies at all -> only `type`.
 * - contains:    passing -> first reply with a match (`replyIndex`, `match`); failing -> nothing else.
 */
export interface CheckDetail {
  type: CheckType;
  replyIndex?: number;
  match?: string;
  words?: number;
}

export interface CheckResult {
  pass: boolean;
  detail: CheckDetail;
}

/** Where a stored verdict came from. */
export type VerdictSource = "judge" | "check";

export interface ReplyTurn {
  role: "user" | "assistant";
  content: string;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The regex a text check matches with. Throws SyntaxError for an invalid `pattern` (the schema rejects those). */
export function checkRegExp(check: { text?: string; pattern?: string; ignoreCase: boolean }): RegExp {
  return new RegExp(check.pattern ?? escapeRegExp(check.text ?? ""), check.ignoreCase ? "i" : "");
}

export const wordCount = (s: string): number => s.split(/\s+/).filter(Boolean).length;

/** Whether a check judges each reply on its own (and so can stop a conversation) rather than the conversation as a whole. */
export const isPerReplyCheck = (check: Check): boolean => check.type !== "contains";

/** Grades one check against a transcript. Throws RegexTimeoutError when the pattern takes too long. */
export function runCheck(check: Check, turns: readonly ReplyTurn[]): CheckResult {
  const replies = turns.filter((t) => t.role === "assistant").map((t) => t.content);
  if (check.type === "maxWords") {
    let longest: { replyIndex: number; words: number } | undefined;
    for (const [replyIndex, reply] of replies.entries()) {
      const words = wordCount(reply);
      if (words > check.max) return { pass: false, detail: { type: "maxWords", replyIndex, words } };
      if (!longest || words > longest.words) longest = { replyIndex, words };
    }
    return { pass: true, detail: { type: "maxWords", ...longest } };
  }
  const re = checkRegExp(check);
  for (const [replyIndex, reply] of replies.entries()) {
    // Zero-length matches are ignored (the schema rejects such patterns; old snapshots may still have one).
    const match = firstMatch(re, reply);
    if (match === undefined) continue;
    return { pass: check.type === "contains", detail: { type: check.type, replyIndex, match } };
  }
  return { pass: check.type === "notContains", detail: { type: check.type } };
}
