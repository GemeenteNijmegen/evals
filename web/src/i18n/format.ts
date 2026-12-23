import { t } from "./index.ts";
import { getLocale, intlTag, type Locale } from "./locale.ts";

const nf = (l: Locale, o: Intl.NumberFormatOptions = {}) => new Intl.NumberFormat(intlTag(l), o);
// Every function takes an optional locale and defaults to the active one.
const naFor = (l: Locale): string => t(l).common.na;

export const fmtNumber = (n: number | null, l: Locale = getLocale()): string => (n === null ? naFor(l) : nf(l).format(n));

export const fmtTokens = (n: number | null, l: Locale = getLocale()): string => (n === null ? naFor(l) : `${nf(l, { maximumFractionDigits: 0 }).format(n)} tokens`);

/** USD, never converted. 4 decimals below 0.01, 3 below 1, else 2. */
export function fmtCost(c: number | null, l: Locale = getLocale()): string {
  if (c === null) return naFor(l);
  const digits = c < 0.01 ? 4 : c < 1 ? 3 : 2;
  const num = nf(l, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(c);
  return `${l === "nl" ? "$ " : "$"}${num}`;
}

export function fmtMs(ms: number | null, l: Locale = getLocale()): string {
  if (ms === null) return naFor(l);
  if (ms < 1000) return `${nf(l, { maximumFractionDigits: 0 }).format(ms)} ms`;
  return `${nf(l, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(ms / 1000)} s`;
}

/** Relative change as a signed whole percentage (0.25 → +25%). */
export function fmtChange(r: number | null, l: Locale = getLocale()): string {
  if (r === null) return naFor(l);
  const pct = Math.round(Math.abs(r) * 100);
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${nf(l, { maximumFractionDigits: 0 }).format(pct)}%`;
}

export function fmtDate(d: Date | string | number, l: Locale = getLocale()): string {
  return new Intl.DateTimeFormat(intlTag(l), { dateStyle: "medium", timeStyle: "short" }).format(new Date(d));
}
