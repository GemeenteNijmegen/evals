import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { detectLocale, plural, setLocale } from "../web/src/i18n/locale.ts";
import { fmtChange, fmtCost, fmtDate, fmtMs, fmtNumber, fmtTokens } from "../web/src/i18n/format.ts";

describe("detectLocale", () => {
  it("a stored choice wins over the browser languages", () => {
    assert.equal(detectLocale("en", ["nl-NL"]), "en");
    assert.equal(detectLocale("nl", ["en-US"]), "nl");
  });
  it("uses the first browser language that is Dutch or English", () => {
    assert.equal(detectLocale(null, ["nl-BE", "en"]), "nl");
    assert.equal(detectLocale(null, ["en-US", "nl"]), "en");
    assert.equal(detectLocale(null, ["de", "nl"]), "nl");
    assert.equal(detectLocale(null, ["de", "fr"]), "en");
    assert.equal(detectLocale(null, []), "en");
  });
  it("ignores a stored value that is not a supported locale", () => {
    assert.equal(detectLocale("fr", ["nl"]), "nl");
    assert.equal(detectLocale("fr", ["de"]), "en");
  });
});

describe("plural", () => {
  const forms = (n: number) => ({ one: "1 scenario", other: `${n} scenarios` });
  it("picks one for 1 and other for the rest, in both languages", () => {
    for (const l of ["en", "nl"] as const) {
      assert.equal(plural(1, forms(1), l), "1 scenario");
      assert.equal(plural(0, forms(0), l), "0 scenarios");
      assert.equal(plural(2, forms(2), l), "2 scenarios");
    }
  });
});

describe("format", () => {
  it("fmtNumber groups digits per locale", () => {
    assert.equal(fmtNumber(1234567, "en"), "1,234,567");
    assert.equal(fmtNumber(1234567, "nl"), "1.234.567");
    assert.equal(fmtNumber(null, "nl"), "n.v.t.");
    assert.equal(fmtNumber(null, "en"), "n/a");
  });
  it("fmtTokens rounds and appends the unit", () => {
    assert.equal(fmtTokens(1234.4, "en"), "1,234 tokens");
    assert.equal(fmtTokens(1234, "nl"), "1.234 tokens");
    assert.equal(fmtTokens(null, "en"), "n/a");
  });
  it("fmtCost is USD with adaptive precision and a locale decimal mark", () => {
    assert.equal(fmtCost(0.0123456, "en"), "$0.012");
    assert.equal(fmtCost(0.0123456, "nl"), "$\u00a00,012");
    assert.equal(fmtCost(0.00123456, "en"), "$0.0012");
    assert.equal(fmtCost(0.00123456, "nl"), "$\u00a00,0012");
    assert.equal(fmtCost(0.5, "en"), "$0.500");
    assert.equal(fmtCost(0.5, "nl"), "$\u00a00,500");
    assert.equal(fmtCost(12.345, "en"), "$12.35");
    assert.equal(fmtCost(1234.5, "nl"), "$\u00a01.234,50");
    assert.equal(fmtCost(0, "en"), "$0.0000");
    assert.equal(fmtCost(null, "en"), "n/a");
    assert.equal(fmtCost(null, "nl"), "n.v.t.");
  });
  it("fmtMs switches from ms to s at one second", () => {
    assert.equal(fmtMs(420.4, "en"), "420 ms");
    assert.equal(fmtMs(1500, "en"), "1.5 s");
    assert.equal(fmtMs(1500, "nl"), "1,5 s");
    assert.equal(fmtMs(null, "nl"), "n.v.t.");
  });
  it("fmtChange shows a sign, a true minus and whole percents", () => {
    assert.equal(fmtChange(0.25, "en"), "+25%");
    assert.equal(fmtChange(-0.256, "en"), "\u221226%");
    assert.equal(fmtChange(0, "nl"), "0%");
    assert.equal(fmtChange(null, "nl"), "n.v.t.");
  });
  it("fmtDate formats per locale", () => {
    const d = new Date(Date.UTC(2026, 10, 28, 12, 0));
    assert.match(fmtDate(d, "en"), /Nov/);
    assert.match(fmtDate(d, "nl"), /nov/);
    assert.match(fmtDate(d.toISOString(), "nl"), /2026/);
  });
  it("reads the active locale when none is passed", () => {
    setLocale("nl");
    assert.equal(fmtNumber(1234), "1.234");
    setLocale("en");
    assert.equal(fmtNumber(1234), "1,234");
  });
});

// --- hardcoded UI text guard ---

const BUILDERS = ["h", "pageHeader", "field", "badge", "emptyState", "card", "spinner"];
const CALL = new RegExp(`(?<![\\w$.])(${BUILDERS.join("|")})\\(`, "g");

/** Strings that are only symbols (arrows, dots, punctuation) are fine to hardcode: they have no letters. */
const hasLetters = (s: string) => /\p{L}/u.test(s.replace(/\$\{[^}]*\}/g, ""));

/**
 * Finds string literals with letters passed directly as arguments to the DOM builders
 * (`h(` skips its tag name). Literals nested deeper (props objects, inner calls) are
 * covered by the inner call's own match or are not UI text.
 */
export function findHardcodedText(source: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  for (const m of source.matchAll(CALL)) {
    if (/function\s+$/.test(source.slice(0, m.index))) continue; // a declaration, not a call
    let depth = 1;
    let arg = 0;
    for (let i = m.index + m[0].length; i < source.length && depth > 0; i++) {
      const c = source[i]!;
      if (c === '"' || c === "'" || c === "`") {
        let j = i + 1;
        let tpl = 0;
        while (j < source.length && (source[j] !== c || tpl > 0)) {
          if (source[j] === "\\") j++;
          else if (c === "`" && source[j] === "$" && source[j + 1] === "{") (tpl++, j++);
          else if (c === "`" && source[j] === "}" && tpl > 0) tpl--;
          j++;
        }
        const text = source.slice(i + 1, j);
        const notText = (m[1] === "h" && arg === 0) || (m[1] === "badge" && arg > 0); // tag name; badge tone/props
        const compared = /[=!]==?\s*$/.test(source.slice(0, i)) || /^\s*[=!]==?/.test(source.slice(j + 1)); // role === "user"
        if (depth === 1 && !notText && !compared && hasLetters(text)) found.push({ line: source.slice(0, i).split("\n").length, text });
        i = j;
      } else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      else if (c === "," && depth === 1) arg++;
    }
  }
  // Text that lives outside builder arguments: user-visible attributes, textContent, dialogs.
  const OTHER = /(?:\b(?:placeholder|title|alt)|"aria-label")\s*:\s*(["'`])((?:(?!\1).)*)\1|\btextContent\s*=\s*(["'`])((?:(?!\3).)*)\3|\b(?:confirm|alert)\(\s*(["'`])((?:(?!\5).)*)\5/g;
  for (const m of source.matchAll(OTHER)) {
    const text = m[2] ?? m[4] ?? m[6] ?? "";
    const identifierLike = text.length < 2 || /^[a-z0-9]+(-[a-z0-9]+)+$/.test(text); // "A", an example slug
    if (hasLetters(text) && !identifierLike) found.push({ line: source.slice(0, m.index).split("\n").length, text });
  }
  return found;
}

/**
 * The component reference page (`#/ui`): its captions are English on purpose, written for the engineer and agents,
 * not users (docs/agents/ui.md). Its sample UI still uses the catalog. The only exception.
 */
const EXEMPT = new Set(["views/ui-preview.ts"]);

/** Every UI source file except the catalog itself and the exempt reference page. */
const uiFiles = readdirSync("web/src", { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".ts") && !f.startsWith("i18n") && !EXEMPT.has(f))
  .map((f) => `web/src/${f}`);

describe("hardcoded UI text", () => {
  it("finds a planted literal in each kind of builder argument", () => {
    assert.deepEqual(findHardcodedText('root.append(h("p", {}, "Hello there"));').map((f) => f.text), ["Hello there"]);
    assert.deepEqual(findHardcodedText('pageHeader("Runs")').map((f) => f.text), ["Runs"]);
    assert.deepEqual(findHardcodedText("emptyState(t().x, `No ${n} found`)").map((f) => f.text), ["No ${n} found"]);
    assert.deepEqual(findHardcodedText('h("button", {}, ok ? "Yes" : t().no)').map((f) => f.text), ["Yes"]);
    assert.equal(findHardcodedText('\n\nbadge("Fail")')[0]?.line, 3);
    assert.deepEqual(findHardcodedText('h("input", { placeholder: "Search runs" })').map((f) => f.text), ["Search runs"]);
    assert.deepEqual(findHardcodedText('h("nav", { "aria-label": "Main" })').map((f) => f.text), ["Main"]);
    assert.deepEqual(findHardcodedText('el.textContent = "Saved";').map((f) => f.text), ["Saved"]);
    assert.deepEqual(findHardcodedText('if (!confirm("Delete it?")) return;').map((f) => f.text), ["Delete it?"]);
  });
  it("ignores tag names, attributes, symbols and catalog lookups", () => {
    const ok = [
      'h("div", { class: "card", role: "alert" }, t().app.loading)',
      'h("a", { href: "#/runs" }, "←", " ", "·", "→ ", `${n}%`)',
      "pageHeader(t().app.pageNotFound)",
      "export function badge(text: string, tone: Tone = \"neutral\") {}",
      'badge(t().x, "fail", { class: "category" })',
      'h("div", {}, role === "user" ? t().a : t().b)',
      'h("input", { placeholder: "support-assistant" })',
      '{ title: "A", turns }',
    ];
    for (const src of ok) assert.deepEqual(findHardcodedText(src), [], src);
  });
  for (const file of uiFiles) {
    it(`${file} has no hardcoded UI text`, () => {
      assert.deepEqual(findHardcodedText(readFileSync(file, "utf8")), []);
    });
  }
});
