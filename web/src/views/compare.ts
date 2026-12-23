import type { ComparedSide, Comparison } from "../../../src/core/compare.ts";
import { api } from "../api.ts";
import { h, pageHeader } from "../dom.ts";
import { fmtCost, fmtMs } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";
import { loadFamilyTitles, runName, versionText } from "../prompt-version.ts";
import { renderSideBySide, type SideData } from "./side-by-side.ts";

/** Cost of a whole conversation: the model under test, simulated user and judge together; null when any part is unreported. */
const conversationCost = (c: { underTest: number | null; simulator: number | null; judge: number | null }): number | null => {
  const parts = [c.underTest, c.simulator, c.judge];
  return parts.some((p) => p === null) ? null : parts.reduce<number>((a, p) => a + p!, 0);
};

const sideVersion = (s: ComparedSide) => (s.promptFamily && s.promptName ? versionText({ family: s.promptFamily, version: s.promptName }) : t().results.compare.unknownVersion);

function sideData(s: ComparedSide, role: string, promptDiffers: boolean): SideData {
  const m = t().results.compare;
  const c = s.conversation;
  const statusLabels: Record<string, string> = t().labels.status;
  return {
    title: m.sideTitle(role, runName({ label: s.runLabel, promptName: s.promptName }), c.sampleIndex + 1),
    meta: [
      h("a", { href: `#/runs/${s.runId}?conversations=${c.id}` }, m.openInRun),
      ...(promptDiffers ? [m.prompt(sideVersion(s))] : []),
      `${s.model}${c.reportedModel && c.reportedModel !== s.model ? ` (${m.answeredBy(c.reportedModel)})` : ""}`,
      `${statusLabels[c.status] ?? c.status} · ${fmtCost(conversationCost(c.cost))} · ${fmtMs(c.latencyMs)}`,
    ],
    turns: c.turns,
    verdicts: c.judgements,
    rubric: s.rubric,
    stoppedEarly: c.stopReason === "check-failed",
    notice: c.status === "errored" ? (c.error ?? m.errored) : c.status === "done" ? undefined : m.notFinished(statusLabels[c.status] ?? c.status),
  };
}

/** `#/compare?a=<conversationId>&b=<conversationId>`: two conversations of one scenario side by side. */
export async function compareView(root: HTMLElement, a: string, b: string): Promise<void> {
  const m = t().results.compare;
  let cmp: Comparison;
  try {
    [cmp] = await Promise.all([api.compare(a, b), loadFamilyTitles()]);
  } catch (e) {
    root.replaceChildren(h("h1", {}, m.title), h("div", { class: "error", id: "compare-error" }, String(e instanceof Error ? e.message : e)));
    return;
  }
  const out: Node[] = [pageHeader(m.titleFor(cmp.scenarioTitle), { back: { href: `#/runs/${cmp.a.runId}`, label: runName({ label: cmp.a.runLabel, promptName: cmp.a.promptName }) } })];
  if (cmp.scenarioVersionsDiffer) out.push(h("div", { class: "warning", id: "version-warning" }, m.scenarioDiffers(cmp.rubricsDiffer)));
  const [va, vb] = [sideVersion(cmp.a), sideVersion(cmp.b)];
  if (va !== vb) out.push(h("div", { class: "muted", id: "prompt-note" }, m.promptVersions(va, vb)));
  else if (cmp.promptsDiffer) out.push(h("div", { class: "muted", id: "prompt-note" }, m.promptTextChanged(va)));
  const promptDiffers = cmp.promptsDiffer || va !== vb;
  // Criteria by their text (this side's wording first), not their ids.
  const texts = new Map([...cmp.b.rubric, ...cmp.a.rubric].map((r) => [r.id, r.criterion]));
  const criteria = (ids: string[]) => ids.map((id) => `“${texts.get(id) ?? id}”`).join(", ");
  out.push(h("p", { id: "diff-summary" }, m.differSummary(cmp.differingCriteria.length, criteria(cmp.differingCriteria))));
  if (cmp.unmatchedCriteria.length) out.push(h("p", { class: "muted" }, m.oneSideOnly(criteria(cmp.unmatchedCriteria))));
  const order = [...new Set([...cmp.a.rubric.map((r) => r.id), ...cmp.b.rubric.map((r) => r.id), ...cmp.unmatchedCriteria])];
  out.push(renderSideBySide(sideData(cmp.a, "A", promptDiffers), sideData(cmp.b, "B", promptDiffers), { differing: new Set(cmp.differingCriteria), criterionOrder: order }));
  root.replaceChildren(...out);
}
