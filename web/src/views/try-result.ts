import type { TryItResult } from "../../../src/core/try-it.ts";
import { h } from "../dom.ts";
import { fmtCost, fmtNumber } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";
import { notJudgedIds, renderChat, renderNotJudged, renderVerdict, rubricMap, type RubricLike } from "./conversation.ts";

/** Chat bubbles, then a verdict per criterion with its reason, then usage and cost per role. */
export function renderTryResult(r: TryItResult, rubric: RubricLike[]): HTMLElement {
  const m = t().scenarios.result;
  const byId = rubricMap(rubric);
  const chat = renderChat(r.turns);
  const note = r.stopReason === "simulator-stop" ? m.simulatorStop : r.stopReason === "check-failed" ? m.checkFailed : m.maxTurns;
  const verdicts = h(
    "div",
    { class: "verdicts" },
    ...r.verdicts.map((v) => renderVerdict(v, byId)),
    ...notJudgedIds(r.stopReason, r.verdicts, byId).map((id) => renderNotJudged(id, byId)),
  );
  const passes = r.verdicts.filter((v) => v.verdict === "pass").length;
  const judged = r.verdicts.filter((v) => v.verdict !== "n/a").length;
  const roles: [string, keyof TryItResult["totals"]][] = [
    [m.roleUnderTest, "underTest"],
    [m.roleSimulator, "simulator"],
    [m.roleJudge, "judge"],
  ];
  const costs = h(
    "table",
    { class: "costs" },
    h("thead", {}, h("tr", {}, h("th", {}, m.role), h("th", { class: "num" }, m.tokens), h("th", { class: "num" }, m.cost))),
    h(
      "tbody",
      {},
      ...roles.map(([label, key]) => {
        const totals = r.totals[key];
        return h("tr", {}, h("td", {}, label), h("td", { class: "num" }, fmtNumber(totals.usage.totalTokens)), h("td", { class: "num" }, fmtCost(totals.cost)));
      }),
    ),
  );
  return h(
    "div",
    { class: "try-result" },
    h("p", { class: "muted small" }, `${m.answeredBy(r.reportedModel)} ${note}`),
    chat,
    h("h3", {}, m.verdicts, " ", h("span", { class: "muted" }, `· ${m.passed(passes, judged)}`)),
    verdicts,
    h("h3", {}, m.usageAndCost),
    costs,
  );
}
