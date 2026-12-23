/**
 * `#/review/<candidateRunId>?baseline=<runId>`: blind A/B review queue. The item shows two anonymous sides
 * ("A" left, "B" right) with the judge's verdicts; nothing identifies the runs until the review is submitted.
 */
import type { NextResponse, ItemSide, Reveal } from "../../../src/core/reviews.ts";
import { AlreadyReviewedError, api } from "../api.ts";
import { emptyState, h, pageHeader } from "../dom.ts";
import { t } from "../i18n/index.ts";
import { renderSideBySide } from "./side-by-side.ts";

type Verdict = "pass" | "fail" | "n/a";
type Pos = "left" | "right";
/** Anonymous side names; letters, not words, so they are the same in every language. */
const SIDE_NAME: Record<Pos, string> = { left: "A", right: "B" };

export async function reviewView(root: HTMLElement, candidateId: string, baselineParam: string | undefined, handoff?: NextResponse): Promise<void> {
  const m = t().results.review;
  const verdictLabel = (v: Verdict) => t().labels.verdict[v];
    const backHref = `#/scorecard/${candidateId}${baselineParam ? `?baseline=${baselineParam}` : ""}`;
  const back = h("a", { href: backHref }, m.backToScorecard); // only where the page has nothing else to do
  const header = (title: string, extra: Partial<Parameters<typeof pageHeader>[1]> = {}) => pageHeader(title, { back: { href: backHref, label: m.scorecard }, ...extra });
  if (!baselineParam) {
    root.replaceChildren(header(m.title), h("div", { class: "error", id: "review-error" }, m.chooseRun), back);
    return;
  }
  let data: NextResponse;
  try {
    // After a lost race the server already sent the next pair along with already_reviewed.
    data = handoff ?? (await api.reviewNext(candidateId, baselineParam));
  } catch (e) {
    root.replaceChildren(header(m.title), h("div", { class: "error", id: "review-error" }, String(e instanceof Error ? e.message : e)), back);
    return;
  }
  const again = () => reviewView(root, candidateId, baselineParam);
  const { item } = data;
  const notice = handoff ? h("div", { class: "note", id: "already-reviewed-notice", role: "status" }, m.alreadyReviewed) : null;
  if (!item) {
    root.replaceChildren(header(m.title), ...(notice ? [notice] : []), h("div", { id: "queue-empty" }, emptyState(m.allDone, m.nothingLeft, back)));
    return;
  }

  const marks: Record<Pos, Map<string, Verdict | "agree">> = { left: new Map(), right: new Map() };
  /** Agree/disagree with one judge verdict, shown in the verdict's own cell. Check verdicts are not correctable. */
  const agreeControl = (pos: Pos, v: ItemSide["verdicts"][number]): Node | null => {
    if (v.source !== "judge") return null;
    const side = pos === "left" ? item.left : item.right;
    const crit = side.rubric.find((r) => r.id === v.criterionId)?.criterion ?? v.criterionId;
    const sel = h(
      "select",
      { "data-correction": `${pos}/${v.criterionId}`, "aria-label": `${m.agreeTitle} ${SIDE_NAME[pos]}: ${crit}` },
      h("option", { value: "" }, m.notReviewed),
      h("option", { value: "agree" }, m.agree(verdictLabel(v.verdict))),
      ...(["pass", "fail", "n/a"] as Verdict[]).filter((x) => x !== v.verdict).map((x) => h("option", { value: x }, m.disagree(verdictLabel(x)))),
    );
    sel.addEventListener("change", () => (sel.value ? marks[pos].set(v.criterionId, sel.value as Verdict | "agree") : marks[pos].delete(v.criterionId)));
    return h("div", { class: "correction" }, sel);
  };

  let preference: "left" | "right" | "tie" | null = null;
  const status = h("div", { class: "error", id: "review-status", role: "alert" });
  const buttons = (["left", "right", "tie"] as const).map((p) => {
    const b = h("button", { type: "button", "data-preference": p, "aria-pressed": "false" }, { left: m.aBetter, right: m.bBetter, tie: m.tie }[p]);
    b.addEventListener("click", () => {
      preference = p;
      buttons.forEach((x) => {
        x.classList.toggle("selected", x === b);
        x.setAttribute("aria-pressed", String(x === b));
      });
    });
    return b;
  });
  const comment = h("textarea", { id: "review-comment", rows: "3", placeholder: m.commentPlaceholder, "aria-label": m.comment });
  const submit = h("button", { type: "button", id: "submit-review", class: "button primary" }, m.submit);
  submit.addEventListener("click", async () => {
    if (!preference) return void (status.textContent = m.pickFirst);
    const corrections: { side: Pos; criterionId: string; verdict: Verdict }[] = [];
    for (const pos of ["left", "right"] as const) {
      const side = pos === "left" ? item.left : item.right;
      for (const [criterionId, mark] of marks[pos]) {
        const judged = side.verdicts.find((v) => v.criterionId === criterionId)!.verdict;
        corrections.push({ side: pos, criterionId, verdict: mark === "agree" ? judged : mark });
      }
    }
    submit.setAttribute("disabled", "");
    try {
      const reveal = await api.submitReview({ candidate: candidateId, baseline: baselineParam, token: item.token, preference, comment: comment.value, corrections });
      showReveal(reveal);
    } catch (e) {
      if (e instanceof AlreadyReviewedError) return void (await reviewView(root, candidateId, baselineParam, e.next));
      submit.removeAttribute("disabled");
      status.textContent = String(e instanceof Error ? e.message : e);
    }
  });

  const revealBox = h("div", { id: "reveal", role: "status" });
  function showReveal(r: Reveal) {
    const who = (w: "candidate" | "baseline") => m.who(w, r[w].label, r[w].model);
    const next = h("button", { type: "button", id: "next-review", class: "button primary" }, data.remaining > 1 ? m.nextPair : m.finish);
    next.addEventListener("click", () => void again());
    revealBox.replaceChildren(
      h("h3", {}, m.saved),
      h("div", {}, m.reviewedBy(r.reviewerName ?? t().common.unknownUser)),
      h("div", {}, m.was("A", who(r.left))),
      h("div", {}, m.was("B", who(r.right))),
      h("div", {}, m.youPreferred(r.preference)),
      h("div", { class: "toolbar" }, next, h("a", { href: `#/compare?a=${r.candidate.conversationId}&b=${r.baseline.conversationId}` }, m.openSideBySide)),
    );
    controlsBox.classList.add("hidden");
  }

  const controlsBox = h(
    "section",
    { id: "review-controls", class: "card" },
    h("h2", {}, m.verdictTitle),
    h("p", { class: "section-intro" }, m.verdictIntro),
    h("div", { class: "toolbar" }, h("div", { class: "segmented", role: "group", "aria-label": m.preference }, ...buttons)),
    comment,
    h("div", { class: "toolbar tight" }, submit),
    status,
  );
  root.replaceChildren(
    header(m.titleFor(item.scenarioTitle)),
    ...(notice ? [notice] : []),
    h("p", { id: "queue-remaining", class: "muted" }, m.remaining(data.remaining)),
    renderSideBySide(
      { title: "A", turns: item.left.turns, verdicts: item.left.verdicts, rubric: item.left.rubric, stoppedEarly: item.left.stoppedEarly },
      { title: "B", turns: item.right.turns, verdicts: item.right.verdicts, rubric: item.right.rubric, stoppedEarly: item.right.stoppedEarly },
      {
        differing: new Set(item.differing),
        criterionOrder: [...new Set([...item.left.rubric, ...item.right.rubric].map((r) => r.id))],
        verdictsIntro: m.agreeIntro,
        verdictExtra: (pos, v) => agreeControl(pos, v as ItemSide["verdicts"][number]),
      },
    ),
    controlsBox,
    revealBox,
  );
}
