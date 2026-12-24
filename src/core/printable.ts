/**
 * Text from a model, the gateway, the identity provider or a file name, safe to print on one line of a terminal or log:
 * control characters, line breaks and characters that change the writing direction are shown as escapes.
 */
export const printable = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, (c) => (c === "\n" ? "\\n" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
