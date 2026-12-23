import { loadFamilyTitles, runName, versionBadge } from "../prompt-version.ts";
import type { CostChange, PreferenceShare, Rate, ReviewRef, RateRow, RoleCost, RunSide, Scorecard } from "../../../src/core/scorecard.ts";
import { api } from "../api.ts";
import { badge, h, pageHeader, tableWrap } from "../dom.ts";
import { fmtChange, fmtCost, fmtMs, fmtNumber, fmtTokens } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";

const pct =(r: number | null) => (r === null ? t().common.na : `${fmtNumber(Math.round(r * 100))}%`);
const fmtDelta = (d: number) => t().results.scorecard.points(`${d > 0 ? "+" : d < 0 ? "−" : ""}${fmtNumber(Math.abs(Math.round(d * 100)))}`);

/** Content that links to the run detail filtered to the conversations behind it (plain text when there are none). */
function link(content: string | (Node | string)[], runId: string, ids: string[], cls = ""): HTMLElement {
  const children = typeof content === "string" ? [content] : content;
  if (!ids.length) return h("span", { class: `muted ${cls}`.trim() }, ...children);
  return h("a", { class: cls, href: `#/runs/${runId}?conversations=${ids.join(",")}`, title: t().results.scorecard.showConversations }, ...children);
}

/** "4/5" with the percentage beside it, linking to the conversations. */
const rateLink = (r: Rate, runId: string) => link([`${fmtNumber(r.passes)}/${fmtNumber(r.total)}`, h("span", { class: "pct" }, pct(r.rate))], runId, [...r.passIds, ...r.failIds], "rate");

const deltaCell = (d: number | null) => h("td", { class: `num ${d === null ? "muted" : d < 0 ? "delta-down" : d > 0 ? "delta-up" : ""}` }, d === null ? t().common.na : fmtDelta(d));

function rateRow(row: RateRow, card: Scorecard, label: Node | string, extra?: Node | null): HTMLElement {
  const cells: Node[] = [h("td", {}, label), h("td", { class: "num" }, rateLink(row.candidate, card.candidate.runId))];
  if (card.baseline) cells.push(h("td", { class: "num" }, rateLink(row.baseline!, card.baseline.runId)), deltaCell(row.delta));
  cells.push(h("td", { class: "nowrap" }, ...(extra ? [extra] : [])));
  return h("tr", { class: row.regression ? "regression" : "", "data-row": row.key }, ...cells);
}

function rateTable(title: string, intro: string, firstHeader: string, rows: RateRow[], card: Scorecard, labelOf: (r: RateRow) => Node | string, extraOf?: (r: RateRow) => Node | null): Node[] {
  const m = t().results.scorecard;
  const head = [
    h("th", {}, firstHeader),
    h("th", { class: "num" }, m.candidateCol),
    ...(card.baseline ? [h("th", { class: "num" }, m.comparedCol), h("th", { class: "num" }, m.change)] : []),
    h("th", {}, h("span", { class: "visually-hidden" }, m.notes)),
  ];
  return [
    h("h2", {}, title),
    h("p", { class: "section-intro" }, intro),
    tableWrap(h("table", {}, h("thead", {}, h("tr", {}, ...head)), h("tbody", {}, ...rows.map((r) => rateRow(r, card, labelOf(r), extraOf?.(r)))))),
  ];
}

function sideCell(s: RunSide, what: "errored" | "latency"): HTMLElement {
  const m = t().results.scorecard.overall;
  if (what === "errored") return link(m.erroredCount(s.errored.count, s.unfinished.count), s.runId, [...s.errored.conversationIds, ...s.unfinished.conversationIds]);
  const l = s.latency;
  return link(m.latencyLine(fmtMs(l.meanMs), fmtMs(l.p50Ms), fmtMs(l.p90Ms), l.count), s.runId, l.conversationIds);
}

/** One headline number: label, big value (linked), small lines under it. */
function stat(label: string, value: Node, sub: string | string[], tone = ""): HTMLElement {
  const subs = typeof sub === "string" ? [sub] : sub;
  return h("div", { class: `stat ${tone}`.trim() }, h("div", { class: "stat-label" }, label), h("div", { class: "stat-value" }, value), ...subs.map((line) => h("div", { class: "stat-sub" }, line)));
}

/** What the model under test cost in one run: money first, tokens when the gateway reported no cost. */
function costStat(label: string, s: RunSide): HTMLElement {
  const m = t().results.scorecard.cost;
  const u = s.cost.underTest;
  const per = u.perConversation;
  const n = s.cost.conversations;
  const value = link(u.cost === null ? fmtTokens(u.totalTokens) : fmtCost(u.cost), s.runId, s.cost.conversationIds);
  return stat(label, value, [
    m.detail(u.cost !== null, fmtTokens(u.totalTokens), fmtNumber(u.inputTokens), fmtNumber(u.outputTokens)),
    n ? m.perConversation(per.cost === null ? null : fmtCost(per.cost), fmtTokens(per.tokens ?? 0), n) : m.noFinished,
  ]);
}

/** Lower is better, so a cheaper candidate is shown as good. */
function costChangeStat(change: CostChange): HTMLElement {
  const m = t().results.scorecard.cost;
  const lead = change.cost ?? change.tokens;
  const tone = lead === null || lead === 0 ? "" : lead < 0 ? "tone-pass" : "tone-fail";
  return stat(m.changeLabel, h("span", {}, fmtChange(lead)), change.cost === null ? m.changeTokensOnly : m.changeTokens(fmtChange(change.tokens)), tone);
}

/** The whole run (model under test, simulated user and judge): secondary, so one quiet line per run. */
function runTotalLine(role: "candidate" | "baseline", s: RunSide): HTMLElement {
  const m = t().results.scorecard.cost;
  const part = (name: string, r: RoleCost) => `${name} ${r.cost === null ? fmtTokens(r.totalTokens) : fmtCost(r.cost)}`;
  const c = s.cost;
  return h(
    "p",
    { class: "run-total small muted" },
    m.wholeRun(role),
    h("strong", {}, c.run.cost === null ? fmtTokens(c.run.totalTokens) : fmtCost(c.run.cost)),
    m.wholeRunDetail(c.run.cost !== null, fmtTokens(c.run.totalTokens), [part(m.roleModelUnderTest, c.underTest), part(m.roleSimulator, c.simulator), part(m.roleJudge, c.judge)].join(", ")),
  );
}

export async function scorecardView(root: HTMLElement, candidateId: string, baseline?: string): Promise<void> {
  const m = t().results.scorecard;
  let card: Scorecard;
  try {
    card = await api.scorecard(candidateId, baseline);
  } catch (e) {
    root.replaceChildren(
      pageHeader(m.title, { back: { href: `#/runs/${candidateId}`, label: m.backToRun } }),
      h("div", { class: "error", id: "scorecard-error" }, String(e instanceof Error ? e.message : e)),
    );
    return;
  }
  const { candidate, baseline: base } = card;
  // Scenario titles, also of scenarios only one run played (from the run snapshots), and family titles for version names.
  const [candRun, baseRun] = await Promise.all([api.run(candidate.runId), base ? api.run(base.runId) : Promise.resolve(undefined), loadFamilyTitles()]);
  const titles = new Map<string, string>([
    ...[...candRun.scenarios, ...(baseRun?.scenarios ?? [])].map((s) => [s.scenarioId, s.scenario.title] as const),
    ...card.scenarios.map((s) => [s.scenarioId, s.title] as const),
  ]);
  const titleOf = (id: string | null | undefined) => (id ? (titles.get(id) ?? id) : "");
  const titleList = (ids: string[]) => ids.map(titleOf).join(", ");
  const row = (role: string, r: RunSide): RunPairRow => ({
    role,
    href: `#/runs/${r.runId}`,
    label: r.label,
    extras: versionBadge(r.prompt, r.promptState),
    ...(r.startedBy !== undefined ? { note: m.startedBy(r.startedBy ?? t().common.unknownUser) } : {}),
  });
  const out: Node[] = [
    pageHeader(m.title, {
      back: { href: `#/runs/${candidate.runId}`, label: runName(candidate) },
      actions: base ? [h("a", { class: "button", href: `#/review/${candidate.runId}?baseline=${base.runId}` }, m.reviewBlind)] : [],
    }),
    runPair([row(m.candidate, candidate), base ? row(m.comparedWith, base) : { role: m.comparedWith, note: m.notCompared }]),
  ];

  const v = card.scenarioVersions;
  const w = m.warnings;
  const warnings: string[] = [];
  if (v.differing.length) warnings.push(w.versionsDiffer(titleList(v.differing.map((d) => d.scenarioId))));
  if (v.candidateOnly.length) warnings.push(w.candidateOnly(titleList(v.candidateOnly)));
  if (v.baselineOnly.length) warnings.push(w.baselineOnly(titleList(v.baselineOnly)));
  if (card.judgePrompts.differing.length) warnings.push(w.judgePromptsDiffer(titleList(card.judgePrompts.differing.map((d) => d.scenarioId))));
  if (card.modelAndPrompt) warnings.push(w.modelAndPrompt(card.modelAndPrompt.candidateModel, card.modelAndPrompt.baselineModel, titleList(card.modelAndPrompt.promptScenarioIds)));
  if (warnings.length) out.push(h("div", { class: "warning", id: "version-warning", role: "note" }, h("strong", { class: "callout-title" }, w.title), ...warnings.map((x) => h("div", {}, x))));

  if (card.criticalFailures.length) {
    out.push(
      h(
        "div",
        { class: "critical", id: "critical-failures" },
        h("strong", {}, m.critical.title(card.criticalFailures.length)),
        ...card.criticalFailures.map((f) => h("div", {}, link(m.critical.line(titleOf(f.scenarioId), f.criterion, f.conversationIds.length), candidate.runId, f.conversationIds))),
      ),
    );
  }

  // Per-criterion "Compare": a candidate conversation of the scenario (a failing one first) next to the
  // baseline conversation with the same sample index.
  let compareLink: ((r: RateRow) => Node | null) | undefined;
  if (base && baseRun) {
    const byId = new Map(candRun.conversations.map((c) => [c.id, c]));
    compareLink = (r) => {
      const ids = [...(r.candidate.failIds ?? []), ...(r.candidate.passIds ?? [])];
      for (const id of ids) {
        const c = byId.get(id);
        const b = c && baseRun.conversations.find((x) => x.scenarioId === c.scenarioId && x.sampleIndex === c.sampleIndex);
        if (c && b) return h("a", { class: "compare-link small", href: `#/compare?a=${c.id}&b=${b.id}` }, m.compare);
      }
      return null;
    };
  }

  // Headline numbers: overall pass rate per run and the change.
  const o = card.overall;
  const stats = h(
    "div",
    { class: "stats", "data-row": o.key },
    stat(m.candidateCol, rateLink(o.candidate, candidate.runId), m.overall.passingAll),
    ...(base && o.baseline
      ? [
          stat(m.comparedCol, rateLink(o.baseline, base.runId), m.overall.passingAll),
          stat(m.change, h("span", {}, o.delta === null ? t().common.na : fmtDelta(o.delta)), o.regression ? m.regression : m.overall.candidateMinusCompared, o.regression ? "tone-fail" : o.delta !== null && o.delta > 0 ? "tone-pass" : ""),
        ]
      : []),
  );

  const costStats = h(
    "div",
    { class: "stats", id: "cost" },
    costStat(m.candidateCol, candidate),
    ...(base && card.costChange ? [costStat(m.comparedCol, base), costChangeStat(card.costChange)] : []),
  );

  const sides = [candidate, ...(base ? [base] : [])];
  out.push(
    h("h2", {}, m.overall.title),
    stats,
    tableWrap(
      h(
        "table",
        { id: "run-stats" },
        h("thead", {}, h("tr", {}, h("th", {}, h("span", { class: "visually-hidden" }, m.overall.measure)), ...sides.map((s) => h("th", {}, s === candidate ? m.candidateCol : m.comparedCol)))),
        h(
          "tbody",
          {},
          h("tr", {}, h("td", { title: m.overall.excludedHint }, m.overall.excluded), ...sides.map((s) => h("td", {}, sideCell(s, "errored")))),
          h("tr", {}, h("td", {}, m.overall.latency), ...sides.map((s) => h("td", {}, sideCell(s, "latency")))),
        ),
      ),
    ),
    h("h2", {}, m.cost.title),
    costStats,
    ...sides.map((s) => runTotalLine(s === candidate ? "candidate" : "baseline", s)),
    ...rateTable(m.category.title, m.category.intro, m.category.header, card.categories, card, (r) => r.label),
    ...rateTable(
      m.criterion.title,
      m.criterion.intro,
      m.criterion.header,
      card.criteria,
      card,
      (r) => h("span", { class: "criterion-label" }, h("span", { class: "scenario-name" }, titleOf(r.scenarioId)), r.label, ...(r.critical ? [" ", h("span", { class: "badge critical-tag" }, t().labels.critical)] : [])),
      compareLink,
    ),
  );
  out.push(...stoppedSection(card));
  out.push(...reviewSections(card, titleOf));
  if (base) out.push(h("p", {}, h("a", { class: "button primary", id: "start-review", href: `#/review/${candidate.runId}?baseline=${base.runId}` }, m.reviewBlindLong)));
  root.replaceChildren(...out);
}

/** Per scenario, how many conversations a failed check stopped early; only shown when there are any. */
function stoppedSection(card: Scorecard): Node[] {
  const m = t().results.scorecard;
  const rows = card.scenarios.filter((r) => r.candidate.stoppedEarly.count || r.baseline?.stoppedEarly.count);
  if (!rows.length) return [];
  const cell = (s: { stoppedEarly: { count: number; conversationIds: string[] } }, runId: string) => h("td", { class: "num" }, link(fmtNumber(s.stoppedEarly.count), runId, s.stoppedEarly.conversationIds));
  const head = [h("th", {}, m.stopped.header), h("th", { class: "num" }, m.candidateCol), ...(card.baseline ? [h("th", { class: "num" }, m.comparedCol)] : [])];
  return [
    h("h2", {}, m.stopped.title),
    h("p", { class: "section-intro" }, m.stopped.intro),
    tableWrap(
      h(
        "table",
        { id: "stopped-early" },
        h("thead", {}, h("tr", {}, ...head)),
        h("tbody", {}, ...rows.map((r) => h("tr", { "data-row": r.scenarioId }, h("td", {}, r.title), cell(r.candidate, card.candidate.runId), ...(card.baseline && r.baseline ? [cell(r.baseline, card.baseline.runId)] : [])))),
      ),
    ),
  ];
}

/** Human preference share and judge agreement; every number links to the conversations of the reviews behind it. */
function reviewSections(card: Scorecard, titleOf: (scenarioId: string) => string): Node[] {
  const m = t().results.scorecard.review;
  const pairLink = (text: string, refs: ReviewRef[]): HTMLElement => {
    const r = refs[0];
    if (!r) return h("span", { class: "muted" }, text);
    return h("a", { href: `#/compare?a=${r.candidateConversationId}&b=${r.baselineConversationId}`, title: refs.length > 1 ? m.opensFirst(refs.length) : "" }, text);
  };
  const p = card.preference;
  const out: Node[] = [h("h2", {}, m.title), h("p", { class: "section-intro" }, m.intro)];
  if (!card.baseline || !p.total) {
    out.push(h("p", { class: "muted", id: "no-reviews" }, card.baseline ? m.none : m.needsBaseline));
    return out;
  }
  const part = (s: PreferenceShare) => h("td", { class: "num" }, pairLink(fmtNumber(s.count), s.reviews), h("span", { class: "pct muted" }, ` ${pct(s.share)}`));
  out.push(
    tableWrap(
      h(
        "table",
        { id: "preference" },
        h("thead", {}, h("tr", {}, h("th", {}, m.reviews), h("th", { class: "num" }, m.candidatePreferred), h("th", { class: "num" }, m.comparedPreferred), h("th", { class: "num" }, m.tie))),
        h("tbody", {}, h("tr", {}, h("td", {}, m.count(p.total)), part(p.candidate), part(p.baseline), part(p.tie))),
      ),
    ),
  );
  const ja = card.judgeAgreement;
  out.push(
    h("h3", {}, `${m.agreement} `, h("span", { class: "muted" }, m.agreementSummary(pct(ja.overall.rate), ja.overall.total))),
    ja.criteria.length
      ? tableWrap(
          h(
            "table",
            { id: "judge-agreement" },
            h("thead", {}, h("tr", {}, h("th", {}, t().results.scorecard.criterion.header), ...[m.agree, m.disagree, m.agreementCol].map((x) => h("th", { class: "num" }, x)))),
            h(
              "tbody",
              {},
              ...ja.criteria.map((r) =>
                h(
                  "tr",
                  { "data-row": r.key },
                  h("td", {}, h("span", { class: "criterion-label" }, h("span", { class: "scenario-name" }, titleOf(r.scenarioId)), r.label)),
                  h("td", { class: "num" }, pairLink(fmtNumber(r.agree), r.agreeReviews)),
                  h("td", { class: "num" }, pairLink(fmtNumber(r.disagree), r.disagreeReviews)),
                  h("td", { class: "num" }, pct(r.rate)),
                ),
              ),
            ),
          ),
        )
      : h("p", { class: "muted" }, m.noVerdicts),
  );
  return out;
}

export interface RunPairRow {
  role: string;
  /** Link and name of the run; absent for a row that only carries a note ("Not compared with another run"). */
  href?: string;
  label?: string;
  extras?: Node[];
  note?: string;
}

/** The runs a scorecard is about, one per row: role, run name (a link), version badge, a muted note. */
export function runPair(rows: RunPairRow[]): HTMLElement {
  return h(
    "dl",
    { class: "run-pair" },
    ...rows.flatMap((r) => [
      h("dt", {}, r.role),
      h(
        "dd",
        {},
        ...(r.href && r.label ? [h("a", { href: r.href }, r.label)] : []),
        ...(r.extras ?? []),
        ...(r.note ? [h("span", { class: "muted" }, r.note)] : []),
      ),
    ]),
  );
}
