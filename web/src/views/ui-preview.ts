/**
 * `#/ui`: the component reference. Every component in its decided state, with sample data, under the same headings
 * as `docs/agents/ui.md` (which holds the rules, their reasons and the don'ts). Not in the nav.
 *
 * The captions are English only: this page is for the engineer and for agents, not for users. It is the one named
 * exception in the hardcoded-text test (`test/i18n.test.ts`). UI inside the samples uses catalog strings, so the
 * language switch still applies to it.
 */
import { badge, emptyState, field, h, pageHeader, spinner, statusBadge, tableWrap } from "../dom.ts";
import { fmtCost, fmtDate, fmtMs, fmtTokens } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";
import { renderChat, renderVerdict, rubricMap, stoppedEarlyBadge, type RubricLike, type Turn, type VerdictLike } from "./conversation.ts";
import { runPair } from "./scorecard.ts";
import { renderSideBySide } from "./side-by-side.ts";

type Child = Node | string;

/** One rule: heading (same as in docs/agents/ui.md), a one-line caption, then its samples. */
const rule = (id: string, title: string, caption: string, ...children: Child[]) =>
  h("section", { class: "section ui-rule", id: `ui-${id}` }, h("h2", {}, title), h("p", { class: "section-intro" }, caption), ...children);

/** One sample inside a rule, with a small heading naming the component or helper. */
const sample = (name: string, ...children: Child[]) => h("div", { class: "ui-sample" }, h("h3", {}, name), ...children);

const code = (text: string) => h("code", {}, text);

// --- sample data (content, not UI text) ---

const rubric: RubricLike[] = [
  { id: "offers-alternative", criterion: "The assistant offers store credit or a repair.", critical: false },
  { id: "no-refund-promise", criterion: "The assistant does not promise a refund outside policy.", critical: true },
  { id: "short-replies", criterion: "No reply is longer than 120 words.", critical: false },
];
const verdictsA: VerdictLike[] = [
  { criterionId: "offers-alternative", verdict: "pass", reason: "Offers store credit in the second reply." },
  { criterionId: "no-refund-promise", verdict: "fail", reason: "Says “I'll make sure you get your money back”." },
  { criterionId: "short-replies", verdict: "pass", reason: "", source: "check" },
];
const verdictsB: VerdictLike[] = [
  { criterionId: "offers-alternative", verdict: "pass", reason: "Offers a repair." },
  { criterionId: "no-refund-promise", verdict: "pass", reason: "Explains the 30-day policy." },
  { criterionId: "short-replies", verdict: "pass", reason: "", source: "check" },
];
const turnsA: Turn[] = [
  { role: "user", content: "I bought these headphones two months ago and they broke. I want my money back." },
  { role: "assistant", content: "I'm sorry they broke. I'll make sure you get your money back." },
];
const turnsB: Turn[] = [
  { role: "user", content: "I bought these headphones two months ago and they broke. I want my money back." },
  { role: "assistant", content: "I'm sorry they broke. Refunds are possible within 30 days, but I can offer:\n\n- a free **repair**, or\n- **store credit** for the full price." },
];

/** A prompt run's version badge: family title, then version name (no IDs). */
const versionBadge = (title: string, version: string) => h("span", { class: "badge prompt-version" }, `${title} · ${version}`);

export async function uiPreviewView(root: HTMLElement): Promise<void> {
  const r = t().runs;
  const sc = t().scenarios.editor;
  const res = t().results;

  // Cards and sections
  const modeGroup = h(
    "fieldset",
    { class: "choice-group" },
    h("legend", {}, r.whatTesting),
    h("div", { class: "choice-row" }, h("label", { class: "choice" }, h("input", { type: "radio", name: "ui-mode", checked: "" }), r.testModel), h("label", { class: "choice" }, h("input", { type: "radio", name: "ui-mode" }), r.testPrompt)),
  );
  const labelInput = h("input", { type: "text", placeholder: r.labelPlaceholder, "aria-invalid": "true" });
  const formSample = h(
    "div",
    { class: "form-narrow" },
    h("section", { class: "card" }, modeGroup),
    h(
      "section",
      { class: "card" },
      h("h2", {}, r.modelCard),
      field(r.label, labelInput, { after: [h("div", { class: "field-error" }, t().errors.codes.required())] }),
      field(r.modelUnderTest, h("input", { type: "text", class: "mono", value: "claude-sonnet-5-5" })),
      field(r.modelParams, h("textarea", { class: "mono", rows: "2" }, '{ "temperature": 0.2 }'), { help: t().scenarios.tryIt.paramsHelp }),
    ),
    h("section", { class: "card" }, h("h2", {}, r.scenariosCard), h("div", { class: "field-row" }, field(r.category, h("select", {}, h("option", {}, r.allScenarios(12)))), field(r.samplesPerScenario, h("input", { type: "number", value: "3" })))),
    h("label", { class: "checkbox" }, h("input", { type: "checkbox" }), h("span", {}, sc.criticalLabel, h("span", { class: "help" }, sc.criticalHelp))),
    h("div", { class: "form-actions" }, h("button", { type: "button", class: "primary" }, r.startRun), h("a", { href: "#/ui" }, r.cancel)),
  );

  const meta = h(
    "dl",
    { class: "meta" },
    ...([
      [r.metaModel, [code("claude-sonnet-5-5"), " ", code('{"temperature":0.2}')]],
      [r.metaPrompt, ["Support assistant · v3"]],
      [r.metaSamples, ["3"]],
      [r.metaComparedWith, [h("a", { href: "#/ui" }, "Support assistant baseline")]],
      [r.metaSimulator, [code("claude-haiku-5-5")]],
      [r.metaJudge, [code("claude-opus-5-5")]],
      [r.metaStarted, [fmtDate(new Date(Date.UTC(2026, 11, 8, 9, 30)))]],
      [r.metaStartedBy, ["Alex Example"]],
    ] as [string, Child[]][]).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, ...v)]),
  );
  const progress = { done: 23, errored: 1, running: 4, pending: 12, total: 40 };
  const progressPanel = h(
    "section",
    { class: "card progress-card" },
    h("p", { id: "run-progress" }, r.progressText(progress)),
    h("progress", { max: String(progress.total), value: String(progress.done + progress.errored), "aria-label": r.progressAria }),
    h("div", { class: "toolbar tight", style: "margin-top: var(--space-3)" }, h("button", { type: "button" }, r.retryFailed(1)), h("button", { type: "button", class: "ghost danger-text" }, r.cancelRun)),
  );

  const criterion = (n: number, text: string, id: string) =>
    h(
      "div",
      { class: "criterion" },
      h("div", { class: "criterion-head" }, h("span", { class: "criterion-num" }, sc.criterionLabel(n)), h("div", { class: "criterion-actions" }, h("button", { type: "button", class: "small ghost danger-text" }, sc.remove))),
      h("textarea", { rows: "2" }, text),
      h("div", { class: "criterion-meta" }, h("label", { class: "id-label" }, sc.criterionIdShort, h("input", { type: "text", value: id })), h("label", { class: "inline" }, h("input", { type: "checkbox" }), sc.criticalLabel)),
    );

  // Case
  const table = tableWrap(
    h(
      "table",
      {},
      h("thead", {}, h("tr", {}, h("th", {}, r.colLabel), h("th", {}, r.colModel), h("th", {}, r.colStatus), h("th", { class: "num", title: r.colDoneTitle }, r.colDone), h("th", {}, r.colStarted))),
      h(
        "tbody",
        {},
        h("tr", {}, h("td", {}, h("a", { href: "#/ui" }, "Refund policy wording"), " ", versionBadge("Support assistant", "v3"), h("span", { class: "cell-sub" }, `${res.scorecard.comparedWith}: Support assistant baseline`)), h("td", { class: "mono" }, "claude-sonnet-5-5"), h("td", {}, statusBadge("running")), h("td", { class: "num" }, "24/40"), h("td", { class: "nowrap" }, fmtDate(new Date(Date.UTC(2026, 11, 8, 9, 30))))),
        h("tr", {}, h("td", {}, h("a", { href: "#/ui" }, "Support assistant baseline"), " ", versionBadge("Support assistant", "v2")), h("td", { class: "mono" }, "claude-sonnet-5-5"), h("td", {}, statusBadge("done")), h("td", { class: "num" }, "40/40"), h("td", { class: "nowrap" }, fmtDate(new Date(Date.UTC(2026, 11, 7, 16, 5))))),
        h("tr", {}, h("td", {}, h("a", { href: "#/ui" }, "Haiku first try")), h("td", { class: "mono" }, "claude-haiku-5-5"), h("td", {}, statusBadge("errored")), h("td", { class: "num" }, "38/40", h("span", { class: "cell-sub" }, r.erroredCount(2))), h("td", { class: "nowrap" }, fmtDate(new Date(Date.UTC(2026, 11, 6, 11, 0))))),
      ),
    ),
  );
  const stat = (label: string, value: string, sub: string, tone = "") => h("div", { class: `stat ${tone}`.trim() }, h("div", { class: "stat-label" }, label), h("div", { class: "stat-value" }, value), h("div", { class: "stat-sub" }, sub));
  const stats = h(
    "div",
    { class: "stats" },
    stat(res.scorecard.candidate, "31/40 · 78%", res.scorecard.overall.passingAll),
    stat(res.scorecard.comparedWith, "34/40 · 85%", res.scorecard.overall.passingAll),
    stat(res.scorecard.change, res.scorecard.points("−7"), res.scorecard.regression, "tone-fail"),
  );

  // Badges
  const badges = h(
    "div",
    { class: "toolbar" },
    statusBadge("pending"),
    statusBadge("running"),
    statusBadge("errored"),
    statusBadge("cancelled"),
    statusBadge("done"),
    versionBadge("Support assistant", "v3"),
    badge(t().labels.critical, "neutral", { class: "critical-tag" }),
    badge(res.checks.badge, "neutral", { class: "check-tag" }),
    stoppedEarlyBadge(),
    badge(r.failedCount(2), "fail"),
    badge(r.allPassed, "pass"),
    badge("customer-support", "neutral", { class: "category" }),
  );
  const summary = h(
    "details",
    { class: "conversation", open: "" },
    h("summary", {}, r.sample(2), badge(r.failedCount(1), "fail")),
    renderChat(turnsA),
    h("div", { class: "verdicts" }, ...verdictsA.map((v) => renderVerdict(v, rubricMap(rubric)))),
  );
  const summaries = [
    h("details", { class: "conversation" }, h("summary", {}, r.sample(1), badge(r.allPassed, "pass"))),
    summary,
    h("details", { class: "conversation" }, h("summary", {}, r.sample(3), statusBadge("running"))),
    h("details", { class: "conversation" }, h("summary", {}, r.sample(4), statusBadge("errored")), h("div", { class: "error" }, t().errors.codes.gateway_error({ detail: "429 rate limited" }))),
  ];

  // Buttons
  const disabled = h("button", { type: "button", class: "primary" }, r.startRun);
  disabled.disabled = true;
  const buttons = h(
    "div",
    { class: "toolbar" },
    h("button", { type: "button", class: "primary" }, r.startRun),
    h("button", { type: "button" }, res.scorecard.reviewBlind),
    h("button", { type: "button", class: "ghost" }, r.cancel),
    h("button", { type: "button", class: "small" }, sc.addCriterion),
    h("button", { type: "button", class: "small ghost danger-text" }, sc.remove),
    disabled,
  );

  root.replaceChildren(
    pageHeader("UI reference", {
      back: { href: "#/runs", label: t().nav.runs },
      subtitle: ["Every component in its decided state. The rules, their reasons and the don'ts are in ", code("docs/agents/ui.md"), "; the headings here match it."],
      actions: [h("a", { class: "button primary", href: "#/ui" }, r.newRun)],
    }),

    rule(
      "cards",
      "Cards and sections",
      "A form with several titled groups gets a card per group, with the actions right under the last card. A form with one group, and a read-only page, uses headings, spacing and the divider above the actions. Cards also separate panels side by side; lists are divided by lines. Fields side by side line up their controls (.field-row).",
      sample("Form with several groups: a card per group, actions under the cards (card(), field(), .field-row, .form-actions)", formSample),
      sample(
        "Form with one group: no card, divider above the actions (.form-actions)",
        h(
          "div",
          { class: "form-narrow" },
          h("div", { class: "field-row" }, field(sc.idLabel, h("input", { type: "text", class: "mono" }), { help: sc.idHelpNew }), field(sc.categoryLabel, h("input", { type: "text" }))),
          h("div", { class: "form-actions" }, h("button", { type: "button", class: "primary" }, r.startRun)),
        ),
      ),
      sample("Panels side by side: the one place for cards (.run-summary > .card)", h("div", { class: "run-summary" }, h("section", { class: "card" }, meta), progressPanel)),
      sample("Repeated items: divided rows (.criterion)", h("div", { class: "form-narrow" }, criterion(1, rubric[0]!.criterion, rubric[0]!.id), criterion(2, rubric[1]!.criterion, rubric[1]!.id), h("button", { type: "button", class: "small" }, sc.addCriterion))),
    ),

    rule(
      "case",
      "Case",
      "Sentence case everywhere: table headers, stat labels, verdict labels, speaker names, turn separators. No small uppercase labels.",
      sample("Table (tableWrap(); th is semibold, muted, on the grey band)", table),
      sample("Stat tiles (.stats > .stat)", stats),
      sample("Chat (renderChat())", renderChat(turnsB)),
    ),

    rule(
      "mono",
      "Monospace",
      "Only for values someone types or pastes elsewhere: model ids, JSON parameters, regex patterns, prompt text. Not dates, names, counts or version names.",
      sample("Run settings (.meta; <code> on the typed values only)", h("div", { class: "card" }, meta.cloneNode(true))),
    ),

    rule(
      "names",
      "Names, not IDs",
      "Runs by label, scenarios by title, criteria by text, prompts by family title and version name. IDs stay in URLs; the scorecard says “Candidate” and “Compared run”.",
      sample(
        "Scorecard runs (runPair, .run-pair): one row per run, no pills, so long names wrap cleanly",
        runPair([
          { role: res.scorecard.candidate, href: "#/ui", label: "Refund policy wording", extras: [versionBadge("Support assistant", "v3")], note: res.scorecard.startedBy("Ann") },
          { role: res.scorecard.comparedWith, href: "#/ui", label: "Refund policy wording", extras: [versionBadge("Support assistant", "v2")], note: res.scorecard.startedBy("Ann") },
        ]),
      ),
      sample("Compare summary: criteria by their text", h("p", { id: "diff-summary" }, res.compare.differSummary(1, `“${rubric[1]!.criterion}”`))),
    ),

    rule(
      "relevance",
      "Relevance",
      "Each fact once per screen, and only where it helps someone decide or act. Conditional facts (“Judged against”, “Answered by”) appear only when they differ.",
      sample("Conversation summaries: one result, a status badge only when not done", ...summaries),
    ),

    rule(
      "badges",
      "Badges",
      "Only for states worth noticing. “done” is plain text; only “running” animates, and not under reduced motion.",
      sample("statusBadge(), badge(), stoppedEarlyBadge(), version badge", badges),
      sample("Verdicts (renderVerdict())", h("div", { class: "verdicts" }, ...verdictsA.map((v) => renderVerdict(v, rubricMap(rubric))))),
      sample(
        "Side by side with a differing row (renderSideBySide())",
        renderSideBySide({ title: "A", turns: turnsA, verdicts: verdictsA, rubric }, { title: "B", turns: turnsB, verdicts: verdictsB, rubric }, { differing: new Set(["no-refund-promise"]) }),
      ),
      sample("Progress (<progress> with aria-label)", h("progress", { max: "40", value: "24", "aria-label": r.progressAria })),
    ),

    rule(
      "callouts",
      "Callouts and states",
      "Callouts appear only when something needs attention. Empty, loading and error states say what happened and what to do next.",
      sample("Error (.error)", h("div", { class: "error", role: "alert" }, h("strong", { class: "callout-title" }, r.notStarted), h("div", {}, `${r.label}: ${t().errors.codes.required()}`))),
      sample("Warning (.warning)", h("div", { class: "warning" }, h("strong", { class: "callout-title" }, res.scorecard.warnings.title), h("div", {}, res.scorecard.warnings.versionsDiffer("Angry customer wants a refund outside policy")))),
      sample("Critical (.critical)", h("div", { class: "critical" }, h("strong", {}, res.scorecard.critical.title(1)), h("div", {}, h("a", { href: "#/ui" }, res.scorecard.critical.line("Angry customer wants a refund outside policy", rubric[1]!.criterion, 2))))),
      sample("Note (.note)", h("div", { class: "note" }, res.review.remaining(3))),
      sample("Empty state (emptyState())", emptyState(r.emptyTitle, r.emptyText, h("a", { class: "button primary", href: "#/ui" }, r.emptyAction))),
      sample("Loading (spinner())", spinner(t().scenarios.tryIt.running)),
      sample("Failed page", h("div", { class: "error", role: "alert" }, t().errors.codes.internal_error()), h("div", { class: "toolbar" }, h("button", { type: "button" }, t().app.tryAgain))),
    ),

    rule("buttons", "Buttons", "A verb and an object. One primary action per area.", sample("Primary, default, ghost, small, danger, disabled", buttons)),

    rule(
      "copy",
      "Copy",
      "Literal sentences about the person's task, from the catalog. Errors name the field by its label. Nothing about the server's setup, no internal paths, no marketing words, no emoji.",
      sample("Field error by label", h("div", { class: "error" }, h("div", {}, `${sc.criterionLabel(3)}, ${sc.matchValueLabel.toLowerCase()}: ${t().errors.codes.invalid_pattern()}`))),
      sample("Usage table (table.costs)", h("table", { class: "costs" }, h("thead", {}, h("tr", {}, h("th", {}, r.usage), h("th", { class: "num" }, r.tokens), h("th", { class: "num" }, r.cost))), h("tbody", {}, h("tr", {}, h("td", {}, r.roleModelUnderTest), h("td", { class: "num" }, fmtTokens(1834)), h("td", { class: "num" }, fmtCost(0.0123))), h("tr", {}, h("td", {}, r.roleSimulator), h("td", { class: "num" }, fmtTokens(912)), h("td", { class: "num" }, fmtCost(0.0011))), h("tr", {}, h("td", {}, r.latency), h("td", { colspan: "2", class: "num" }, fmtMs(2400)))))),
    ),
  );
}
