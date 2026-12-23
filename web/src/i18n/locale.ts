export type Locale = "en" | "nl";

const isLocale = (v: string | null): v is Locale => v === "en" || v === "nl";

/** Pure detection: a stored choice wins, else the first browser language we support (nl* or en*) decides; English otherwise. */
export function detectLocale(stored: string | null, languages: readonly string[]): Locale {
  if (isLocale(stored)) return stored;
  const first = languages.map((l) => l.toLowerCase()).find((l) => l.startsWith("nl") || l.startsWith("en"));
  return first?.startsWith("nl") ? "nl" : "en";
}

let current: Locale = "en";
const listeners = new Set<(l: Locale) => void>();

function storedLocale(): string | null {
  try {
    return localStorage.getItem("locale");
  } catch {
    return null;
  }
}

/** Read the stored choice and the browser languages once, at startup. */
export function initLocale(): Locale {
  current = detectLocale(storedLocale(), typeof navigator === "undefined" ? [] : navigator.languages);
  if (typeof document !== "undefined") document.documentElement.lang = current;
  return current;
}

export const getLocale = (): Locale => current;

/** Remember the choice, set `<html lang>` and tell listeners (main.ts re-renders nav and page). */
export function setLocale(l: Locale): void {
  current = l;
  try {
    localStorage.setItem("locale", l);
  } catch {
    /* storage unavailable: the choice lasts for this page load only */
  }
  if (typeof document !== "undefined") document.documentElement.lang = l;
  for (const fn of listeners) fn(l);
}

export function onLocaleChange(fn: (l: Locale) => void): void {
  listeners.add(fn);
}

/** Active `Intl` locale tag. */
export const intlTag = (l: Locale = current): string => (l === "nl" ? "nl-NL" : "en-US");

/** Pick the message form for `n` with `Intl.PluralRules` (active locale unless given). */
export function plural(n: number, forms: { one: string; other: string }, l: Locale = current): string {
  return new Intl.PluralRules(intlTag(l)).select(n) === "one" ? forms.one : forms.other;
}

