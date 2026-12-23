import { t } from "./i18n/index.ts";

/** Tiny element builder; text goes through textContent so nothing is parsed as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

type Child = Node | string;

export interface PageHeaderOptions {
  /** Link back to the parent list, e.g. { href: "#/runs", label: "Runs" }. */
  back?: { href: string; label: string };
  /** Shown next to the title (badges). */
  titleExtras?: Child[];
  /** One plain-language line under the title. */
  subtitle?: Child | Child[];
  /** Buttons on the right. */
  actions?: Child[];
}

/** Page title block: optional breadcrumb, h1 (with extras), subtitle and actions on the right. */
export function pageHeader(title: string, opts: PageHeaderOptions = {}): HTMLElement {
  const text = h("div", { class: "page-header-text" });
  if (opts.back) text.append(h("div", { class: "breadcrumb" }, h("a", { href: opts.back.href }, `← ${opts.back.label}`)));
  text.append(h("h1", {}, title, ...(opts.titleExtras ?? [])));
  if (opts.subtitle !== undefined) {
    const sub = Array.isArray(opts.subtitle) ? opts.subtitle : [opts.subtitle];
    text.append(h("p", { class: "subtitle" }, ...sub));
  }
  const header = h("header", { class: "page-header" }, text);
  if (opts.actions?.length) header.append(h("div", { class: "page-actions" }, ...opts.actions));
  return header;
}

export type Tone = "pass" | "fail" | "warn" | "accent" | "neutral";

/** Small rounded label. `tone` picks a semantic colour. */
export function badge(text: string, tone: Tone = "neutral", props: Record<string, string> = {}): HTMLElement {
  const cls = ["badge", tone === "neutral" ? "" : `tone-${tone}`, props.class ?? ""].filter(Boolean).join(" ");
  return h("span", { ...props, class: cls }, text);
}

/**
 * Run or conversation status ("pending" | "running" | "done" | "errored" | "cancelled"): raw status as class, translated
 * label as text. A coloured badge for every state worth noticing; "done", the normal end state, is plain muted text.
 */
export const statusBadge = (status: string): HTMLElement => {
  const labels: Record<string, string> = t().labels.status;
  return h("span", { class: status === "done" ? "status-plain status-done" : `badge status-${status}` }, labels[status] ?? status);
};

/** Placeholder for a list with nothing in it, with an optional next step. */
export function emptyState(title: string, text: string, action?: Child): HTMLElement {
  return h("div", { class: "empty-state" }, h("h2", {}, title), h("p", {}, text), ...(action ? [h("p", {}, action)] : []));
}

let fieldSeq = 0;
/**
 * A labelled form control with optional help text:
 * `<div class="field"><div class="field-head"><label for>…</label><span class="help">…</span></div><div class="field-body">control…</div></div>`.
 * Head and body are separate so fields side by side in a `.field-row` line up their controls even when one has
 * longer (or no) help text. Gives the control an id if it has none and links the help text via aria-describedby.
 */
export function field(label: string, control: HTMLElement, opts: { help?: string; after?: Child[]; class?: string } = {}): HTMLElement {
  if (!control.id) control.id = `f${++fieldSeq}`;
  const head = h("div", { class: "field-head" }, h("label", { for: control.id }, label));
  if (opts.help) {
    const help = h("span", { class: "help", id: `${control.id}-help` }, opts.help);
    control.setAttribute("aria-describedby", help.id);
    head.append(help);
  }
  return h("div", { class: `field ${opts.class ?? ""}`.trim() }, head, h("div", { class: "field-body" }, control, ...(opts.after ?? [])));
}

/**
 * A titled part of a single-column page or form: heading, optional intro, content; spacing separates it from the next.
 * Use this, not `card`, unless the panels sit side by side or compete for attention (docs/agents/ui.md).
 */
export function section(title: string | null, intro: string | null, ...children: Child[]): HTMLElement {
  return h(
    "section",
    { class: "section" },
    ...(title ? [h("h2", {}, title)] : []),
    ...(intro ? [h("p", { class: "section-intro" }, intro)] : []),
    ...children,
  );
}

/** A bordered panel, only for panels side by side or competing for attention (docs/agents/ui.md). */
export function card(title: string | null, intro: string | null, ...children: Child[]): HTMLElement {
  return h(
    "section",
    { class: "card" },
    ...(title ? [h("h2", {}, title)] : []),
    ...(intro ? [h("p", { class: "section-intro" }, intro)] : []),
    ...children,
  );
}

/** Inline spinner with a message, for work in progress. */
export const spinner = (text: string): HTMLElement => h("span", { class: "status-text" }, h("span", { class: "spinner", "aria-hidden": "true" }), text);

/** Wrap a table so wide content scrolls inside it instead of the page. */
export const tableWrap = (table: HTMLTableElement): HTMLElement => h("div", { class: "table-wrap" }, table);
