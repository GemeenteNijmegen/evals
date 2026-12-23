/**
 * Side-by-side rendering of two conversations of one scenario: chat bubbles aligned by turn (the shorter side is
 * padded), then one row per criterion with each side's verdict and reason; `differing` criteria are highlighted.
 *
 * Reusable for the blind A/B review queue: the caller decides which conversation goes left/right and what
 * identifying information to show. Identity is shown only through `title` and `meta`; leave them out (or pass
 * "Conversation A"/"Conversation B") and the output contains nothing that names the run or model.
 */
import { h } from "../dom.ts";
import { t } from "../i18n/index.ts";
import { renderBubble, renderVerdict, rubricMap, stoppedEarlyBadge, type RubricLike, type Turn, type VerdictLike } from "./conversation.ts";

export interface SideData {
  /** Column heading, e.g. "Candidate #3" or "A". */
  title: string;
  /** Extra lines under the heading (status, model, cost, latency). Omit to hide. */
  meta?: (Node | string)[];
  turns: Turn[];
  verdicts: VerdictLike[];
  /** This side's own rubric (its scenario snapshot). */
  rubric: RubricLike[];
  /** Shown above the chat, e.g. an errored conversation's error. */
  notice?: string;
  /** A failed check ended this conversation early. */
  stoppedEarly?: boolean;
}

export interface SideBySideOptions {
  /** Criterion ids whose verdicts differ between the sides; highlighted. */
  differing: ReadonlySet<string>;
  /** Criterion ids to list, in order. Defaults to every id judged on either side. */
  criterionOrder?: string[];
  /** A line under the "Verdicts" heading, e.g. what the controls in the cells are for. */
  verdictsIntro?: string;
  /** Extra content under a verdict, in its cell (the review's agree/disagree control); null for none. */
  verdictExtra?: (side: "left" | "right", verdict: VerdictLike) => Node | null;
}

const cell = (...children: (Node | string)[]) => h("div", { class: "cell" }, ...children);
const empty = (text: string) => cell(h("div", { class: "pad muted" }, text));

export function renderSideBySide(left: SideData, right: SideData, opts: SideBySideOptions): HTMLElement {
  const m = t().results.sideBySide;
  const grid = h("div", { class: "side-by-side" });
  for (const s of [left, right]) {
    const head = cell(h("h3", {}, s.title), ...(s.meta ?? []).map((m) => h("div", { class: "muted" }, m)), ...(s.stoppedEarly ? [h("div", {}, stoppedEarlyBadge())] : []), ...(s.notice ? [h("div", { class: "error" }, s.notice)] : []));
    head.classList.add("side-head");
    grid.append(head);
  }
  // A plain line before each exchange that starts with a user message; the turn number is for screen readers only.
  const rows = Math.max(left.turns.length, right.turns.length);
  let turnNo = 0;
  for (let i = 0; i < rows; i++) {
    if (left.turns[i]?.role === "user" || right.turns[i]?.role === "user") grid.append(h("div", { class: "turn-label" }, h("span", { class: "visually-hidden" }, m.turn(++turnNo))));
    for (const s of [left, right]) {
      const turn = s.turns[i];
      grid.append(turn ? cell(renderBubble(turn)) : empty(i === 0 ? m.noTurns : m.conversationEnded));
    }
  }
  const ids = opts.criterionOrder ?? [...new Set([...left.verdicts, ...right.verdicts].map((v) => v.criterionId))];
  const maps = [rubricMap(left.rubric), rubricMap(right.rubric)];
  if (ids.length) {
    grid.append(h("h3", { class: "span-2" }, m.verdicts));
    const legend = [opts.verdictsIntro, opts.differing.size ? m.highlighted : undefined].filter(Boolean).join(" ");
    if (legend) grid.append(h("p", { class: "span-2 legend muted small" }, legend));
  }
  for (const id of ids) {
    const diff = opts.differing.has(id);
    [left, right].forEach((s, k) => {
      const v = s.verdicts.find((x) => x.criterionId === id);
      const extra = v && opts.verdictExtra ? opts.verdictExtra(k === 0 ? "left" : "right", v) : null;
      const c = cell(v ? renderVerdict(v, maps[k]!) : h("div", { class: "pad muted" }, t().results.checks.notJudged), ...(extra ? [extra] : []));
      c.setAttribute("data-criterion", id);
      if (diff) c.classList.add("differs");
      grid.append(c);
    });
  }
  return grid;
}
