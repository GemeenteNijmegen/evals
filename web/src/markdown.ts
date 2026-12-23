/**
 * A small Markdown parser for chat messages: turns model output into a tree that `renderMarkdown` (conversation.ts)
 * builds DOM from with text nodes only, so nothing in a message is ever interpreted as HTML. Pure (no DOM), so it
 * is unit-tested in Node.
 *
 * Covers what models commonly write: headings, paragraphs (single newlines kept as line breaks), **bold**,
 * *italic*, ~~strikethrough~~, `code`, fenced code blocks, bullet and numbered lists (nested), block quotes,
 * horizontal rules, GFM tables and links (http, https and mailto only; others stay text). Raw HTML is shown as text.
 */

export type Inline =
  | { type: "text"; text: string }
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: Inline[] }
  | { type: "br" };

export type Align = "left" | "center" | "right" | null;

export type Block =
  | { type: "heading"; level: number; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "code"; lang: string; text: string }
  | { type: "list"; ordered: boolean; start: number; items: Block[][] }
  | { type: "quote"; children: Block[] }
  | { type: "hr" }
  | { type: "table"; align: Align[]; header: Inline[][]; rows: Inline[][][] };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const isBlank = (l: string) => l.trim() === "";
const indentOf = (l: string) => l.length - l.trimStart().length;

export function parseMarkdown(src: string): Block[] {
  return parseBlocks(src.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"));
}

function parseBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(lines[i]!)) body.push(lines[i++]!);
      i++; // closing fence (or end of input)
      blocks.push({ type: "code", lang: fence[2] ?? "", text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1]!.length, children: parseInline(heading[2] ?? "") });
      i++;
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !isBlank(lines[i]!)) {
        const q = QUOTE.exec(lines[i]!);
        body.push(q ? q[1]! : lines[i]!);
        i++;
      }
      blocks.push({ type: "quote", children: parseBlocks(body) });
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && lines[i + 1]!.includes("-")) {
      const header = splitRow(line);
      const align = splitRow(lines[i + 1]!).map((c): Align => {
        const l = c.startsWith(":");
        const r = c.endsWith(":");
        return l && r ? "center" : r ? "right" : l ? "left" : null;
      });
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes("|")) {
        const cells = splitRow(lines[i++]!);
        rows.push(header.map((_, c) => parseInline(cells[c] ?? "")));
      }
      blocks.push({ type: "table", align: header.map((_, c) => align[c] ?? null), header: header.map((c) => parseInline(c)), rows });
      continue;
    }

    const item = LIST_ITEM.exec(line);
    if (item) {
      const [list, next] = parseList(lines, i);
      blocks.push(list);
      i = next;
      continue;
    }

    // Paragraph: runs until a blank line or the start of another block.
    const body: string[] = [];
    while (i < lines.length && !isBlank(lines[i]!) && (body.length === 0 || !startsBlock(lines[i]!))) body.push(lines[i++]!.trim());
    blocks.push({ type: "paragraph", children: parseInline(body.join("\n")) });
  }
  return blocks;
}

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) || LIST_ITEM.test(line);
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\\" && s[k + 1] === "|") {
      cur += "|";
      k++;
    } else if (s[k] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += s[k];
  }
  cells.push(cur.trim());
  return cells;
}

/** A list starting at `start`: items of the same kind at the same indent; deeper lines belong to the item above. */
function parseList(lines: string[], start: number): [Block, number] {
  const first = LIST_ITEM.exec(lines[start]!)!;
  const indent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const items: Block[][] = [];
  let i = start;
  while (i < lines.length) {
    const m = LIST_ITEM.exec(lines[i]!);
    if (!m || m[1]!.length !== indent || /\d/.test(m[2]!) !== ordered) break;
    const contentIndent = indent + m[2]!.length + 1;
    const body = [m[3]!];
    i++;
    while (i < lines.length) {
      const l = lines[i]!;
      if (isBlank(l)) {
        // A blank line continues the item only when indented content follows.
        let j = i;
        while (j < lines.length && isBlank(lines[j]!)) j++;
        if (j < lines.length && indentOf(lines[j]!) > indent) {
          body.push(...lines.slice(i, j).map(() => ""));
          i = j;
          continue;
        }
        break;
      }
      const sub = LIST_ITEM.exec(l);
      if (indentOf(l) > indent) body.push(l.slice(Math.min(indentOf(l), contentIndent)));
      else if (!sub && !startsBlock(l)) body.push(l.trim()); // lazy continuation
      else break;
      i++;
    }
    items.push(parseBlocks(body));
    // Blank lines between items keep the list going.
    let j = i;
    while (j < lines.length && isBlank(lines[j]!)) j++;
    const nextItem = j < lines.length ? LIST_ITEM.exec(lines[j]!) : null;
    if (j > i && nextItem && nextItem[1]!.length === indent && /\d/.test(nextItem[2]!) === ordered) i = j;
  }
  return [{ type: "list", ordered, start: ordered ? parseInt(first[2]!, 10) : 1, items }, i];
}

const PUNCT = /[!-/:-@[-`{-~]/;
const SAFE_HREF = /^(https?:\/\/|mailto:)/i;

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ type: "text", text });
    text = "";
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === "\\" && i + 1 < src.length && PUNCT.test(src[i + 1]!)) {
      text += src[i + 1];
      i += 2;
      continue;
    }
    if (c === "\n") {
      flush();
      out.push({ type: "br" });
      i++;
      continue;
    }
    if (c === "`") {
      const run = /^`+/.exec(src.slice(i))![0];
      const end = src.indexOf(run, i + run.length);
      if (end !== -1) {
        flush();
        out.push({ type: "code", text: src.slice(i + run.length, end).replace(/\n/g, " ").replace(/^ (.*) $/, "$1") });
        i = end + run.length;
        continue;
      }
      text += run;
      i += run.length;
      continue;
    }
    if (c === "[") {
      const close = matchBracket(src, i);
      if (close !== -1 && src[close + 1] === "(") {
        const end = matchParen(src, close + 1);
        if (end !== -1) {
          const href = src.slice(close + 2, end).trim().split(/\s+/)[0]!.replace(/^<|>$/g, "");
          const label = parseInline(src.slice(i + 1, close));
          flush();
          if (SAFE_HREF.test(href)) out.push({ type: "link", href, children: label });
          else out.push(...label);
          i = end + 1;
          continue;
        }
      }
    }
    if (c === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(src.slice(i));
      if (auto) {
        flush();
        out.push({ type: "link", href: auto[1]!, children: [{ type: "text", text: auto[1]! }] });
        i += auto[0].length;
        continue;
      }
    }
    const emph = emphasisAt(src, i);
    if (emph) {
      flush();
      out.push({ type: emph.type, children: parseInline(src.slice(i + emph.width, emph.end)) });
      i = emph.end + emph.width;
      continue;
    }
    text += c;
    i++;
  }
  flush();
  return out;
}

/** Index of the `)` closing the `(` at `open`, allowing balanced parentheses inside (URLs like wiki links). */
function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let k = open; k < src.length && src[k] !== "\n"; k++) {
    if (src[k] === "(") depth++;
    else if (src[k] === ")" && --depth === 0) return k;
  }
  return -1;
}

function matchBracket(src: string, open: number): number {
  let depth = 0;
  for (let k = open; k < src.length; k++) {
    if (src[k] === "\\") k++;
    else if (src[k] === "[") depth++;
    else if (src[k] === "]" && --depth === 0) return k;
  }
  return -1;
}

/**
 * Emphasis opening at `i`: `**`/`__` strong, `*`/`_` em, `~~` del. The opener must be followed by non-space and the
 * closer preceded by non-space; `_` must not sit inside a word (snake_case stays as is).
 */
function emphasisAt(src: string, i: number): { type: "strong" | "em" | "del"; width: number; end: number } | null {
  const c = src[i]!;
  if (c !== "*" && c !== "_" && c !== "~") return null;
  const double = src[i + 1] === c;
  if (c === "~" && !double) return null;
  const width = double ? 2 : 1;
  const delim = c.repeat(width);
  const after = src[i + width];
  if (after === undefined || /\s/.test(after) || after === c) return null;
  if (c === "_" && i > 0 && /\w/.test(src[i - 1]!)) return null;
  for (let k = i + width + 1; k <= src.length - width; k++) {
    if (src[k - 1] === "\\") continue;
    if (src.slice(k, k + width) !== delim) continue;
    if (/\s/.test(src[k - 1]!)) continue;
    if (src[k + width] === c) continue; // part of a longer run
    if (width === 1 && src[k - 1] === c) continue;
    if (c === "_" && k + width < src.length && /\w/.test(src[k + width]!)) continue;
    if (src.slice(i + width, k).includes("\n\n")) return null;
    return { type: c === "~" ? "del" : width === 2 ? "strong" : "em", width, end: k };
  }
  return null;
}
