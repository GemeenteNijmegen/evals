import vm from "node:vm";

/** How long one match may take. A normal pattern needs well under a millisecond. */
export const REGEX_TIMEOUT_MS = 100;

/** A pattern was stopped because matching took too long. */
export class RegexTimeoutError extends Error {
  constructor(readonly pattern: string) {
    super(`the pattern of a check took too long to match: ${pattern}`);
    this.name = "RegexTimeoutError";
  }
}

const script = new vm.Script(`(() => {
  for (const m of text.matchAll(new RegExp(source, flags + "g"))) if (m[0] !== "" || emptyToo) return m[0];
})()`);
let context: vm.Context | undefined;

/**
 * The first match of a user-written pattern in `text`, or undefined. Zero-length matches count only with `emptyToo`.
 * JavaScript regular expressions can backtrack for longer than anyone wants to wait and can't be interrupted, except in
 * `node:vm`, whose timeout also stops a running match. The vm is used for that timeout only, not as a sandbox: the
 * script is fixed and the pattern and text are plain strings. Throws RegexTimeoutError.
 */
export function firstMatch(re: { source: string; flags: string }, text: string, opts: { emptyToo?: boolean } = {}): string | undefined {
  context ??= vm.createContext({});
  Object.assign(context, { source: re.source, flags: re.flags, text, emptyToo: opts.emptyToo ?? false });
  try {
    return script.runInContext(context, { timeout: REGEX_TIMEOUT_MS });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") throw new RegexTimeoutError(re.source);
    throw e;
  } finally {
    context.text = "";
  }
}
