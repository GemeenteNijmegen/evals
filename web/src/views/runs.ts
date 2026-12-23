import { parseVersionId, type ConversationDetail, type RunDetailView } from "../../../src/core/run-types.ts";
import { runFieldName } from "../field-names.ts";
import { api, ValidationError } from "../api.ts";
import { badge, card, emptyState, field, h, pageHeader, statusBadge } from "../dom.ts";
import { fmtCost, fmtDate, fmtMs, fmtTokens } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";
import { startPolling } from "../poll.ts";
import { loadModels, modelPicker, modelsNote } from "../models.ts";
import { buildRunRequest, categoryCounts, compareVersionChoices, testableVersions, type Comparison } from "../run-form.ts";
import { loadFamilyTitles, runName, versionLine } from "../prompt-version.ts";
import { notJudgedIds, renderChat, renderNotJudged, renderVerdict, rubricMap, stoppedEarlyBadge, type RubricLike } from "./conversation.ts";

/** The progress line under the bar; the status itself is the badge in the heading. */
const statusLine = (p: RunDetailView["progress"]) => t().runs.progressText(p);

let stopWatching: (() => void) | undefined;

/** Muted lines under a table cell's main text, one fact per line; nothing for an absent fact. */
const subLine = (version: (Node | string)[], compared: string | null): HTMLElement[] => [
  ...(version.length ? [h("span", { class: "cell-sub" }, ...version)] : []),
  ...(compared ? [h("span", { class: "cell-sub" }, compared)] : []),
];

export async function runsView(root: HTMLElement): Promise<void> {
  stopWatching?.();
  const [{ runs }] = await Promise.all([api.runs(), loadFamilyTitles()]);
  const m = t().runs;
  const byId = new Map(runs.map((r) => [r.id, r]));
  const rows = runs.map((r) => {
    const baseline = r.baselineRunId ? byId.get(r.baselineRunId) : undefined;
    return h(
      "tr",
      { "data-run": String(r.id) },
      // Plain lines under the label: the version tested, then what it was compared with. No pills in a list.
      h("td", {}, h("a", { href: `#/runs/${r.id}` }, r.label), ...subLine(r.prompt ? versionLine(r.prompt, r.promptState) : [], baseline ? m.comparedWith(runName(baseline)) : null)),
      h("td", { class: "mono" }, r.model),
      h("td", {}, statusBadge(r.status)),
      h("td", { class: "run-starter" }, r.startedBy ?? t().common.unknownUser),
      h(
        "td",
        { class: "num" },
        `${r.progress.done}/${r.progress.total}`,
        ...(r.progress.errored ? [h("span", { class: "cell-sub text-fail" }, m.erroredCount(r.progress.errored))] : []),
      ),
      h("td", { class: "num muted" }, fmtDate(r.createdAt)),
    );
  });
  const newRun = h("a", { class: "button primary", href: "#/runs/new", id: "new-run" }, m.newRun);
  root.replaceChildren(
    pageHeader(m.title, {
      subtitle: m.subtitle,
      actions: [newRun],
    }),
    runs.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: "runs-table" },
            h(
              "thead",
              {},
              h("tr", {}, h("th", {}, m.colLabel), h("th", {}, m.colModel), h("th", {}, m.colStatus), h("th", {}, m.colStartedBy), h("th", { class: "num", title: m.colDoneTitle }, m.colDone), h("th", { class: "num" }, m.colStarted)),
            ),
            h("tbody", {}, ...rows),
          ),
        )
      : emptyState(m.emptyTitle, m.emptyText, h("a", { class: "button primary", href: "#/runs/new" }, m.emptyAction)),
  );
}

export async function newRunView(root: HTMLElement, query?: URLSearchParams): Promise<void> {
  stopWatching?.();
  const [{ scenarios }, { runs }, { families }, models] = await Promise.all([api.scenarios(), api.runs(), api.prompts(), loadModels()]);
  const m = t().runs;
  const familyById = (id: string) => families.find((f) => f.id === id);
  const prefill = parseVersionId(query?.get("prompt"));
  const prefilled = prefill && familyById(prefill.family) && testableVersions(familyById(prefill.family)!).includes(prefill.version) ? prefill : null;

  const radio = (name: string, value: string, text: string, checked: boolean) => {
    const input = h("input", { type: "radio", name, value });
    input.checked = checked;
    return { input, label: h("label", { class: "choice" }, input, h("span", {}, text)) };
  };

  // What is being tested
  const modeModel = radio("mode", "model", m.testModel, !prefilled);
  const modePrompt = radio("mode", "prompt", m.testPrompt, Boolean(prefilled));
  const modeGroup = h("fieldset", { class: "choice-group" }, h("legend", {}, m.whatTesting), h("div", { class: "choice-row" }, modeModel.label, modePrompt.label));
  const mode = (): "model" | "prompt" => (modePrompt.input.checked ? "prompt" : "model");

  // Prompt card
  const familySelect = h("select", { name: "family" });
  for (const f of families) familySelect.append(h("option", { value: f.id }, m.familyOption(f.title, f.scenarioCount)));
  if (prefilled) familySelect.value = prefilled.family;
  const versionSelect = h("select", { name: "version" });
  const promptCard = card(m.promptCard, null, h("div", { class: "field-row" }, field(m.family, familySelect), field(m.version, versionSelect)));
  const currentFamily = () => familyById(familySelect.value);

  // Model card
  const label = h("input", { type: "text", name: "label", placeholder: m.labelPlaceholder, required: "" });
  const labelError = h("div", { class: "field-error", "data-error": "label" });
  const model = modelPicker(models, "model", { role: "model" });
  const simulatorModel = modelPicker(models, "simulatorModel", { defaultModel: models.defaults.simulator, role: "simulator" });
  const judgeModel = modelPicker(models, "judgeModel", { defaultModel: models.defaults.judge, role: "judge" });
  const params = h("textarea", { rows: "3", name: "params", class: "mono" });
  params.value = "{}";
  const modelCard = card(
    m.modelCard,
    null,
    field(m.label, label, { after: [labelError] }),
    field(m.modelUnderTest, model),
    field(m.modelParams, params),
    h("div", { class: "field-row" }, field(m.simulatorModel, simulatorModel), field(m.judgeModel, judgeModel)),
    ...[modelsNote(models)].filter((n) => n !== null),
  );

  // Scenarios card
  const category = h("select", { name: "category" });
  const samples = h("input", { type: "number", name: "samples", min: "1", value: "3" });
  const scenariosCard = card(m.scenariosCard, null, h("div", { class: "field-row" }, field(m.category, category), field(m.samplesPerScenario, samples)));

  // Compare with: one radio group
  const compareNone = radio("compare", "none", m.compareNothing, true);
  const compareRun = radio("compare", "run", m.compareEarlierRun, false);
  const compareVersion = radio("compare", "version", m.compareVersion, false);
  const compareVersionSelect = h("select", { name: "compareVersion", "aria-label": m.compareVersionAria });
  const compareRunSelect = h("select", { name: "compareRun", "aria-label": m.compareRunAria }, h("option", { value: "" }, m.chooseRun));
  for (const r of runs) compareRunSelect.append(h("option", { value: String(r.id) }, `${runName(r)} (${r.model})`));
  compareVersion.label.append(compareVersionSelect, h("span", { class: "muted" }, m.compareVersionHint));
  compareRun.label.append(compareRunSelect);
  const compareGroup = h("fieldset", { class: "choice-group" }, h("legend", {}, m.compareWith));
  const compareCard = card(null, null, compareGroup);
  compareVersionSelect.addEventListener("change", () => (compareVersion.input.checked = true));
  compareRunSelect.addEventListener("change", () => (compareRun.input.checked = true));

  const errors = h("div");
  const submit = h("button", { type: "submit", class: "primary" }, m.startRun);

  // Rebuild the controls that depend on the mode, family or version.
  const fillCategories = () => {
    const { total, categories } = categoryCounts(scenarios, mode() === "prompt" ? familySelect.value : null);
    const keep = category.value;
    category.replaceChildren(h("option", { value: "" }, m.allScenarios(total)), ...categories.map((c) => h("option", { value: c.category }, `${c.category} (${c.count})`)));
    category.value = categories.some((c) => c.category === keep) ? keep : "";
  };
  const fillVersions = (preferred?: string) => {
    const versions = currentFamily() ? testableVersions(currentFamily()!) : [];
    versionSelect.disabled = versions.length === 0;
    versionSelect.replaceChildren(...(versions.length ? versions.map((v) => h("option", { value: v }, v)) : [h("option", { value: "" }, m.noOtherVersions)]));
    if (preferred && versions.includes(preferred)) versionSelect.value = preferred;
  };
  const fillCompareVersions = () => {
    const f = currentFamily();
    const keep = compareVersionSelect.value;
    const choices = f && versionSelect.value ? compareVersionChoices(f, versionSelect.value) : [];
    compareVersionSelect.replaceChildren(...choices.map((v) => h("option", { value: v }, v === f!.current ? m.versionCurrent(v) : v)));
    if (choices.includes(keep)) compareVersionSelect.value = keep;
  };
  const layoutCompare = () => {
    const prompt = mode() === "prompt";
    compareGroup.replaceChildren(h("legend", {}, m.compareWith), ...(prompt ? [compareVersion.label, compareRun.label, compareNone.label] : [compareNone.label, compareRun.label]));
  };
  const blocked = () => mode() === "prompt" && versionSelect.disabled;
  const refresh = () => {
    const prompt = mode() === "prompt";
    promptCard.hidden = !prompt;
    fillCategories();
    fillCompareVersions();
    submit.disabled = blocked();
    if (!prompt && compareVersion.input.checked) compareNone.input.checked = true;
  };
  // Switching mode resets the choices that no longer apply.
  const onModeChange = () => {
    category.value = "";
    compareRunSelect.value = "";
    layoutCompare();
    if (mode() === "prompt") {
      fillVersions();
      compareVersion.input.checked = true;
    } else compareNone.input.checked = true;
    refresh();
  };
  modeModel.input.addEventListener("change", onModeChange);
  modePrompt.input.addEventListener("change", onModeChange);
  familySelect.addEventListener("change", () => {
    fillVersions();
    refresh();
  });
  versionSelect.addEventListener("change", fillCompareVersions);

  fillVersions(prefilled?.version);
  layoutCompare();
  if (prefilled) compareVersion.input.checked = true;
  refresh();

  const form = h("form", { class: "form-narrow", novalidate: "" }, card(null, null, modeGroup), promptCard, modelCard, scenariosCard, compareCard, errors, h("div", { class: "form-actions" }, submit, h("a", { href: "#/runs" }, m.cancel)));
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    errors.replaceChildren();
    labelError.textContent = "";
    label.removeAttribute("aria-invalid");
    const showError = (msgs: string[], title = m.notStarted) => errors.replaceChildren(h("div", { class: "error", role: "alert" }, h("strong", { class: "callout-title" }, title), ...msgs.map((m) => h("div", {}, m))));
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(params.value.trim() || "{}");
    } catch {
      errors.replaceChildren(h("div", { class: "error" }, m.paramsInvalid));
      return;
    }
    const comparison: Comparison = compareVersion.input.checked ? { kind: "version", version: compareVersionSelect.value } : compareRun.input.checked ? { kind: "run", runId: compareRunSelect.value || null } : { kind: "none" };
    const built = buildRunRequest(
      { mode: mode(), label: label.value, model: model.value, params: parsed, simulatorModel: simulatorModel.value, judgeModel: judgeModel.value, category: category.value, samples: Number(samples.value), family: familySelect.value, version: versionSelect.value, comparison },
      currentFamily(),
    );
    if (!built.ok && built.field === "label") {
      labelError.textContent = built.error;
      label.setAttribute("aria-invalid", "true");
      label.focus();
      return;
    }
    if (!built.ok) return showError([built.error]);
    submit.disabled = true;
    try {
      const { id } = await api.createRun(built.input);
      location.hash = `#/runs/${id}`;
    } catch (e) {
      showError(e instanceof ValidationError ? Object.entries(e.errors).map(([k, v]) => `${runFieldName(k)}: ${v}`) : [String(e instanceof Error ? e.message : e)]);
      submit.disabled = blocked();
    }
  });
  root.replaceChildren(pageHeader(m.newRunTitle, { back: { href: "#/runs", label: m.title } }), form);
}

/** `filter`: comma-separated conversation ids; when given only those conversations are shown, expanded. */
export async function runDetailView(root: HTMLElement, id: string, filter?: string): Promise<void> {
  const m = t().runs;
  const only = filter ? new Set(filter.split(",")) : null;
  stopWatching?.();
  const [run] = await Promise.all([api.run(id), loadFamilyTitles()]);
  const baseline = run.baselineRunId === null ? undefined : await api.run(run.baselineRunId).catch(() => undefined);
  const status = h("p", { id: "run-progress", role: "status" });
  const bar = h("progress", { max: "1", value: "0", "aria-label": m.progressAria });
  const statusPill = h("span");
  const actions = h("div", { class: "toolbar" });
  const body = h("div");
  const links = [h("a", { class: "button primary", id: "open-scorecard", href: `#/scorecard/${run.id}` }, m.scorecard), ...(run.baselineRunId ? [h("a", { class: "button", id: "open-review", href: `#/review/${run.id}?baseline=${run.baselineRunId}` }, m.reviewBlind)] : [])];
  const filterBar = only
    ? [h("div", { class: "filter-bar" }, h("span", { class: "badge", id: "filter-note" }, m.showing(only.size)), h("a", { href: `#/runs/${run.id}` }, m.showAll))]
    : [];
  root.replaceChildren(
    pageHeader(run.label, { back: { href: "#/runs", label: m.title }, titleExtras: [statusPill], actions: links }),
    h("div", { class: "run-summary" }, h("section", { class: "card" }, renderMeta(run, baseline)), h("section", { class: "card progress-card" }, status, bar, actions)),
    ...filterBar,
    body,
  );

  const paint = (r: RunDetailView) => {
    const p = r.progress;
    statusPill.replaceChildren(statusBadge(r.status));
    status.textContent = statusLine(p);
    bar.setAttribute("max", String(p.total));
    bar.setAttribute("value", String(p.done + p.errored));
    const open = new Set([...body.querySelectorAll("details[open]")].map((d) => d.getAttribute("data-conversation")));
    actions.replaceChildren(...(r.status === "running" ? [cancelButton(r)] : r.status === "done" && p.errored > 0 ? [retryButton(r)] : []));
    body.replaceChildren(...renderConversations(r, only, baseline));
    for (const d of body.querySelectorAll("details")) if (open.has(d.getAttribute("data-conversation"))) d.setAttribute("open", "");
  };
  const retryButton = (r: RunDetailView) => {
    const button = h("button", { type: "button", id: "retry-failed" }, m.retryFailed(r.progress.errored));
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await api.retryFailed(r.id);
        await runDetailView(root, r.id); // re-render in running state and resume live updates
      } catch (e) {
        actions.append(h("div", { class: "error" }, String(e instanceof Error ? e.message : e)));
        button.disabled = false;
      }
    });
    return button;
  };
  const cancelButton = (r: RunDetailView) => {
    const button = h("button", { type: "button", id: "cancel-run" }, m.cancelRun);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await api.cancelRun(r.id);
        paint(await api.run(r.id));
      } catch (e) {
        actions.append(h("div", { class: "error" }, String(e instanceof Error ? e.message : e)));
        button.disabled = false;
      }
    });
    return button;
  };
  paint(run);
  if (run.status !== "running") return;

  // Live: poll the run every few seconds until it is done (paused while the tab is hidden).
  stopWatching = startPolling(async () => {
    const r = await api.run(id);
    paint(r);
    return r.status !== "running";
  });
}

const usesList = (uses: RunDetailView["promptsPlayed"]): Node =>
  h("span", {}, ...uses.flatMap((u, i) => [...(i ? [", "] : []), ...versionLine(u, u.state)]));

const usesKey = (uses: RunDetailView["promptsPlayed"]): string => uses.map((u) => `${u.family}/${u.version}`).sort().join(",");

function renderMeta(run: RunDetailView, baseline?: RunDetailView): HTMLElement {
  const m = t().runs;
  // Monospace only for what someone would type or paste: model ids and their JSON parameters.
  const model = (id: string, params: unknown) => h("span", {}, h("code", {}, id), " ", h("code", {}, JSON.stringify(params)));
  return h(
    "dl",
    { class: "meta" },
    ...[
      [m.metaModel, model(run.model, run.modelParams)],
      ...(run.promptsPlayed.length ? [[m.metaPrompt, usesList(run.promptsPlayed)]] : []),
      // Judged against: only when the judge saw a different prompt than the one played.
      ...(run.judgedAgainst.length && usesKey(run.judgedAgainst) !== usesKey(run.promptsPlayed) ? [[m.metaJudgedAgainst, usesList(run.judgedAgainst)]] : []),
      [m.metaSamples, String(run.samplesPerScenario)],
      [m.metaComparedWith, run.baselineRunId === null ? m.metaNothing : h("a", { href: `#/runs/${run.baselineRunId}` }, baseline ? runName(baseline) : t().common.na)],
      [m.metaSimulator, model(run.simulator.model, run.simulator.params)],
      [m.metaJudge, model(run.judge.model, run.judge.params)],
      [m.metaStarted, fmtDate(run.createdAt)],
      [m.metaStartedBy, run.startedBy ?? t().common.unknownUser],
    ].flatMap(([k, v]) => [h("dt", {}, k as string), h("dd", {}, v as Node | string)]),
  );
}

function renderConversations(run: RunDetailView, only: Set<string> | null, baseline?: RunDetailView): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const s of run.scenarios) {
    const convs = run.conversations.filter((c) => c.scenarioId === s.scenarioId && (!only || only.has(c.id)));
    if (only && !convs.length) continue;
    out.push(
      h("div", { class: "scenario-group" }, h("h2", {}, s.scenario.title), h("span", { class: "badge category" }, s.scenario.category)),
      ...convs.map((c) => renderConversation(c, rubricMap(s.scenario.rubric), only !== null, compareControl(c, baseline), run.model)),
    );
  }
  return out;
}

function renderConversation(c: ConversationDetail, rubric: Map<string, RubricLike>, open = false, compare?: HTMLElement, model?: string): HTMLElement {
  const m = t().runs;
  const failed = c.judgements.filter((j) => j.verdict === "fail").length;
  const outcome = c.status === "done" ? [failed ? badge(m.failedCount(failed), "fail") : badge(m.allPassed, "pass")] : [];
  const stopped = c.status === "done" && c.stopReason === "check-failed";
  const summary = h("summary", {}, m.sample(c.sampleIndex + 1), ...(c.status === "done" ? [] : [statusBadge(c.status)]), ...(stopped ? [stoppedEarlyBadge()] : []), ...outcome);
  const detail = h("details", { "data-conversation": String(c.id), class: "conversation" }, summary);
  if (open) detail.setAttribute("open", "");
  if (c.error) detail.append(h("div", { class: "error" }, c.error));
  if (c.turns.length) detail.append(renderChat(c.turns));
  const notJudged = notJudgedIds(c.stopReason, c.judgements, rubric);
  if (c.judgements.length || notJudged.length) detail.append(h("div", { class: "verdicts" }, ...c.judgements.map((j) => renderVerdict(j, rubric)), ...notJudged.map((id) => renderNotJudged(id, rubric))));
  if (compare) detail.append(compare);
  if (c.usage) {
    const roles = [[m.roleModelUnderTest, "underTest"], [m.roleSimulator, "simulator"], [m.roleJudge, "judge"]] as const;
    detail.append(
      h(
        "table",
        { class: "costs" },
        h("thead", {}, h("tr", {}, h("th", {}, m.usage), h("th", { class: "num" }, m.tokens), h("th", { class: "num" }, m.cost))),
        h(
          "tbody",
          {},
          ...roles.map(([name, key]) => h("tr", {}, h("td", {}, name), h("td", { class: "num" }, fmtTokens(c.usage![key].totalTokens)), h("td", { class: "num" }, fmtCost(c.cost[key])))),
          h("tr", {}, h("td", {}, m.latency), h("td", { colspan: "2", class: "num" }, fmtMs(c.latencyMs))),
          // Answered by: only when the provider reports a different model than the one asked for.
          ...(c.reportedModel && c.reportedModel !== model ? [h("tr", {}, h("td", {}, m.answeredBy), h("td", { colspan: "2", class: "num mono" }, c.reportedModel))] : []),
        ),
      ),
    );
  }
  return detail;
}

/**
 * "Compare with…": pick a conversation of the same scenario in the compared run (default: same sample index) and
 * open the side-by-side view with this conversation on the left. Nothing without a compared run.
 */
function compareControl(c: ConversationDetail, baseline?: RunDetailView): HTMLElement | undefined {
  if (!baseline) return undefined;
  const m = t().runs;
  const options = baseline.conversations.filter((x) => x.scenarioId === c.scenarioId);
  if (!options.length) return h("div", { class: "muted compare small" }, m.noConversationsOfScenario(runName(baseline)));
  const pick = options.find((x) => x.sampleIndex === c.sampleIndex) ?? options[0]!;
  const select = h("select", { class: "compare-select", "aria-label": m.comparedConversationAria }, ...options.map((x) => h("option", { value: String(x.id) }, m.compareOption(runName(baseline), x.sampleIndex + 1, t().labels.status[x.status]))));
  select.value = String(pick.id);
  const link = h("a", { class: "button compare-link", href: `#/compare?a=${c.id}&b=${pick.id}` }, m.compareSideBySide);
  select.addEventListener("change", () => link.setAttribute("href", `#/compare?a=${c.id}&b=${select.value}`));
  return h("div", { class: "toolbar compare" }, select, link);
}
