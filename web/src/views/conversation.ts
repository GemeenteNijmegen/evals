/** Shared rendering of a conversation: chat bubbles and verdicts. Used by run detail, Try it and the side-by-side view. */
import type { Check, CheckDetail, VerdictSource } from "../../../src/core/checks.ts";
import { h } from "../dom.ts";
import { t } from "../i18n/index.ts";
import { parseMarkdown, type Block, type Inline } from "../markdown.ts";

export interface Turn {
  role: "user" | "assistant";
  content: string;
}
export interface VerdictLike {
  criterionId: string;
  verdict: "pass" | "fail" | "n/a";
  reason: string;
  /** Absent means the judge graded it. */
  source?: VerdictSource;
  detail?: CheckDetail | null;
}
export interface RubricLike {
  id: string;
  criterion: string;
  critical: boolean;
  /** The check that grades this criterion, if any (the max of `maxWords` is shown in its detail). */
  check?: Check;
}

/** Why a check verdict came out as it did, through the catalog. Reply numbers are 1-based. */
export function checkDetailText(d: CheckDetail, verdict: VerdictLike["verdict"], check?: Check): string {
  const m = t().results.checks;
  const reply = (d.replyIndex ?? 0) + 1;
  const max = check?.type === "maxWords" ? check.max : null;
  switch (d.type) {
    case "notContains":
      return d.match !== undefined && d.replyIndex !== undefined ? m.contains(reply, d.match) : m.noneContains;
    case "contains":
      return verdict === "pass" && d.match !== undefined && d.replyIndex !== undefined ? m.contains(reply, d.match) : m.noneContains;
    case "maxWords":
      if (d.words === undefined) return m.noReplies;
      return verdict === "fail" && d.replyIndex !== undefined ? m.wordsOver(reply, d.words, max) : m.longest(d.words, max);
  }
}

export function renderBubble(turn: Turn): HTMLElement {
  const fromUser = turn.role === "user";
  return h(
    "div",
    { class: `bubble ${turn.role}`, "data-role": turn.role },
    h("div", { class: "who" }, fromUser ? t().runs.bubbleSimulatedUser : t().runs.bubbleModel),
    renderMarkdown(turn.content),
  );
}

/**
 * A message's Markdown as DOM. Built from elements and text nodes only (never innerHTML), so model output cannot
 * inject markup; links are limited to http(s)/mailto by the parser and open in a new tab. The source text stays
 * in `data-source` for copying or tests.
 */
export function renderMarkdown(src: string): HTMLElement {
  const root = h("div", { class: "md" }, ...parseMarkdown(src).map(block));
  root.dataset.source = src;
  return root;
}

function block(b: Block): HTMLElement {
  switch (b.type) {
    case "heading":
      return h(`h${Math.min(b.level + 2, 6)}` as "h3", {}, ...inline(b.children));
    case "paragraph":
      return h("p", {}, ...inline(b.children));
    case "code":
      return h("pre", {}, h("code", b.lang ? { "data-lang": b.lang } : {}, b.text));
    case "list": {
      const items = b.items.map((blocks) => h("li", {}, ...blocks.map(block)));
      return b.ordered ? h("ol", b.start !== 1 ? { start: String(b.start) } : {}, ...items) : h("ul", {}, ...items);
    }
    case "quote":
      return h("blockquote", {}, ...b.children.map(block));
    case "hr":
      return h("hr");
    case "table": {
      const cell = (tag: "th" | "td", content: Inline[], c: number) => h(tag, b.align[c] ? { style: `text-align: ${b.align[c]}` } : {}, ...inline(content));
      return h(
        "div",
        { class: "md-table" },
        h(
          "table",
          {},
          h("thead", {}, h("tr", {}, ...b.header.map((c, i) => cell("th", c, i)))),
          h("tbody", {}, ...b.rows.map((r) => h("tr", {}, ...r.map((c, i) => cell("td", c, i))))),
        ),
      );
    }
  }
}

function inline(nodes: Inline[]): (Node | string)[] {
  return nodes.map((n) => {
    switch (n.type) {
      case "text":
        return n.text;
      case "br":
        return h("br");
      case "code":
        return h("code", {}, n.text);
      case "link":
        return h("a", { href: n.href, target: "_blank", rel: "noopener noreferrer" }, ...inline(n.children));
      default:
        return h(n.type === "strong" ? "strong" : n.type === "em" ? "em" : "del", {}, ...inline(n.children));
    }
  });
}

export function renderChat(turns: Turn[]): HTMLElement {
  return h("div", { class: "chat" }, ...turns.map(renderBubble));
}

/**
 * One verdict with its reason; `rubric` supplies the criterion text, critical flag and check. A check verdict is
 * marked as a check and explains itself through its structured detail instead of a prose reason.
 */
export function renderVerdict(v: VerdictLike, rubric: Map<string, RubricLike>): HTMLElement {
  const r = rubric.get(v.criterionId);
  const isCheck = v.source === "check";
  const why = isCheck ? (v.detail ? checkDetailText(v.detail, v.verdict, r?.check) : "") : v.reason;
  return h(
    "div",
    { class: `verdict ${v.verdict === "n/a" ? "na" : v.verdict}${isCheck ? " check" : ""}`, "data-verdict": v.criterionId, ...(isCheck ? { "data-source": "check" } : {}) },
    h("strong", {}, t().labels.verdict[v.verdict]),
    h(
      "span",
      { class: "verdict-text" },
      r?.criterion ?? v.criterionId,
      ...(r?.critical ? [" ", h("span", { class: "badge critical-tag" }, t().labels.critical)] : []),
      ...(isCheck ? [" ", h("span", { class: "badge check-tag" }, t().results.checks.badge)] : []),
    ),
    ...(why ? [h("div", { class: "muted" }, why)] : []),
  );
}

/** A criterion with no verdict because a failed check stopped the conversation early. */
export function renderNotJudged(criterionId: string, rubric: Map<string, RubricLike>): HTMLElement {
  const r = rubric.get(criterionId);
  return h(
    "div",
    { class: "verdict na not-judged", "data-verdict": criterionId, "data-not-judged": "true" },
    h("strong", {}, t().results.checks.notJudged.toUpperCase()),
    h("span", { class: "verdict-text" }, r?.criterion ?? criterionId),
  );
}

/** The criteria of a conversation a failed check stopped early that got no verdict. */
export const notJudgedIds = (stopReason: string | null, verdicts: VerdictLike[], rubric: Map<string, RubricLike>): string[] =>
  stopReason === "check-failed" ? [...rubric.keys()].filter((id) => !verdicts.some((v) => v.criterionId === id)) : [];

/** "Stopped early" tag for a conversation a failed check cut short. */
export const stoppedEarlyBadge = (): HTMLElement => h("span", { class: "badge tone-warn stopped-early", title: t().results.checks.stoppedEarlyHint }, t().results.checks.stoppedEarly);

export const rubricMap = (rubric: RubricLike[]) => new Map(rubric.map((r) => [r.id, r]));
