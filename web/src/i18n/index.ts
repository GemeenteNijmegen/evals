import { en, type Messages } from "./en/index.ts";
import { nl } from "./nl/index.ts";
import { getLocale, type Locale } from "./locale.ts";

export type { Messages };
export { getLocale, setLocale, plural, initLocale, onLocaleChange, detectLocale, type Locale } from "./locale.ts";

const catalogs: Record<Locale, Messages> = { en, nl };

/** The active catalog. Call at render time, never at module load, so switching language works. */
export const t = (l: Locale = getLocale()): Messages => catalogs[l];
