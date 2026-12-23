/**
 * Review service: blind A/B review items, submission and listing, over the run engine and the blob store.
 *
 * Blindness: `next()` returns only opaque left/right sides and a pair token (the two conversation keys, sorted,
 * so the token's order says nothing about which is the candidate). It carries no run id, label, model, reported
 * model, cost, latency or conversation id. Identity is revealed only in the response to `submit()` (and in
 * `list()`, which only returns submitted reviews).
 *
 * Wire vocabulary: preference is "left" | "right" | "tie"; corrections name a side ("left" | "right"). The
 * server maps them to candidate/baseline using the stored left side ("A" = candidate conversation).
 *
 * Corrections: the UI lets the reviewer mark each criterion agree / disagree(+verdict). A correction row is
 * stored for every criterion the reviewer explicitly marked (agree rows carry the judge's verdict). Criteria
 * left unmarked are not counted in judge agreement. A criterion graded by a check cannot be corrected.
 */
import { keys, SLUG_SOURCE } from "../blob/keys.ts";
import type { BlobStore } from "../blob/store.ts";
import type { DocCache } from "./doc-cache.ts";
import { reviewDocSchema, SCHEMA_VERSION, type ReviewDoc } from "./documents.ts";
import { fieldError, type FieldErrors } from "./errors.ts";
import { parseConversationKey } from "./ids.ts";
import { buildQueue, defaultChooseLeft, type ChooseLeft, type Side } from "./review-queue.ts";
import type { ConversationDetail, RunDetail } from "./run-types.ts";
import type { ReviewForScorecard } from "./scorecard.ts";
import type { UserService } from "./users.ts";

export type Verdict = "pass" | "fail" | "n/a";
export type SidePos = "left" | "right";

export interface ItemSide {
  turns: ConversationDetail["turns"];
  verdicts: ConversationDetail["judgements"];
  rubric: RunDetail["scenarios"][number]["scenario"]["rubric"];
  /** A failed check cut the conversation short (not judged criteria have no verdict). */
  stoppedEarly: boolean;
}
export interface ReviewItem {
  token: string;
  scenarioId: string;
  scenarioTitle: string;
  /** Criterion ids whose verdicts differ between the two sides. */
  differing: string[];
  left: ItemSide;
  right: ItemSide;
}
export interface NextResponse {
  /** Unreviewed pairs left, including the returned one. */
  remaining: number;
  item: ReviewItem | null;
}

export interface SubmitInput {
  candidateRunId: string;
  baselineRunId: string;
  token: unknown;
  preference: unknown;
  comment?: unknown;
  corrections?: unknown;
  /** The signed-in user (`req.user.id`) who is submitting. */
  reviewerId: string;
}
export interface Reveal {
  reviewId: string;
  /** Display name of the reviewer who submitted; null when their user record is gone. */
  reviewerName: string | null;
  preference: "candidate" | "baseline" | "tie";
  left: "candidate" | "baseline";
  right: "candidate" | "baseline";
  candidate: { runId: string; label: string; model: string; conversationId: string };
  baseline: { runId: string; label: string; model: string; conversationId: string };
}
export interface ReviewRecord {
  id: string;
  scenarioId: string;
  candidateConversationId: string;
  baselineConversationId: string;
  /** Which of the two was shown on the left. */
  leftWas: "candidate" | "baseline";
  preference: "candidate" | "baseline" | "tie";
  comment: string | null;
  reviewerId: string;
  /** Display name from the reviewer's user blob; null when it is gone. */
  reviewerName: string | null;
  createdAt: string;
  corrections: { conversationId: string; side: "candidate" | "baseline"; criterionId: string; humanVerdict: Verdict; judgeVerdict: Verdict | null; agrees: boolean }[];
}

export type SubmitResult = { ok: true; reveal: Reveal } | { ok: false; reason: "invalid"; errors: FieldErrors } | { ok: false; reason: "not_found" | "duplicate" };

export interface ReviewService {
  next(candidate: RunDetail, baseline: RunDetail): Promise<NextResponse>;
  submit(input: SubmitInput, candidate: RunDetail, baseline: RunDetail): Promise<SubmitResult>;
  list(candidate: RunDetail, baseline: RunDetail): Promise<ReviewRecord[]>;
  /** Reviews in the shape the scorecard reads. */
  forScorecard(candidate: RunDetail, baseline: RunDetail): Promise<ReviewForScorecard[]>;
}

const VERDICTS = ["pass", "fail", "n/a"];

export function createReviewService(deps: { store: BlobStore; cache: DocCache; users: UserService; chooseLeft?: ChooseLeft }): ReviewService {
  const { store, cache } = deps;
  const chooseLeft = deps.chooseLeft ?? defaultChooseLeft;

  /** Stored reviews of conversations of the two runs (A = candidate, B = baseline), read through the cache. Invalid documents are reported and skipped. */
  async function rows(candidate: RunDetail, baseline: RunDetail): Promise<(ReviewDoc & { id: string })[]> {
    const found = (await store.list(keys.reviewsPrefix()))
      .map((e) => ({ ...e, m: new RegExp(`^reviews/(${SLUG_SOURCE})--(${SLUG_SOURCE})\\.json$`).exec(e.key) }))
      .filter((e) => e.m && e.m[1]!.startsWith(`${candidate.id}-`) && e.m[2]!.startsWith(`${baseline.id}-`));
    const docs = await Promise.all(found.map(async (e) => ({ id: `${e.m![1]}--${e.m![2]}`, r: await cache.read(e.key, reviewDocSchema, e.etag) })));
    return docs.flatMap((d) => (d.r.ok === true ? [{ ...d.r.doc, id: d.id }] : []));
  }

  async function next(candidate: RunDetail, baseline: RunDetail): Promise<NextResponse> {
    const reviewed = (await rows(candidate, baseline)).map((r) => [r.candidateConversationId, r.baselineConversationId] as const);
    const queue = buildQueue({ candidate, baseline, reviewed, chooseLeft });
    const pair = queue[0];
    if (!pair) return { remaining: 0, item: null };
    const side = (c: ConversationDetail, run: RunDetail): ItemSide => ({
      turns: c.turns,
      verdicts: c.judgements,
      stoppedEarly: c.stopReason === "check-failed",
      rubric: run.scenarios.find((s) => s.scenarioId === c.scenarioId)?.scenario.rubric ?? [],
    });
    const [lc, rc, lr, rr] = pair.leftSide === "A" ? [pair.candidate, pair.baseline, candidate, baseline] : [pair.baseline, pair.candidate, baseline, candidate];
    const lv = new Map(lc.judgements.map((j) => [j.criterionId, j.verdict]));
    const rv = new Map(rc.judgements.map((j) => [j.criterionId, j.verdict]));
    const differing = [...lv.keys()].filter((id) => rv.has(id) && rv.get(id) !== lv.get(id));
    return {
      remaining: queue.length,
      item: {
        token: [pair.candidate.id, pair.baseline.id].sort().join("--"),
        scenarioId: pair.scenarioId,
        scenarioTitle: candidate.scenarios.find((s) => s.scenarioId === pair.scenarioId)?.scenario.title ?? pair.scenarioId,
        differing,
        left: side(lc, lr),
        right: side(rc, rr),
      },
    };
  }

  async function submit(input: SubmitInput, candidate: RunDetail, baseline: RunDetail): Promise<SubmitResult> {
    const errors: FieldErrors = {};
    const m = typeof input.token === "string" ? new RegExp(`^(${SLUG_SOURCE})--(${SLUG_SOURCE})$`).exec(input.token) : null;
    if (!m || !parseConversationKey(m[1]) || !parseConversationKey(m[2])) return { ok: false, reason: "not_found" };
    const ids = [m[1]!, m[2]!];
    const cc = candidate.conversations.find((c) => ids.includes(c.id));
    const bc = baseline.conversations.find((c) => ids.includes(c.id));
    if (!cc || !bc || cc.id === bc.id || cc.scenarioId !== bc.scenarioId || cc.status !== "done" || bc.status !== "done") return { ok: false, reason: "not_found" };

    const pref = input.preference;
    if (pref !== "left" && pref !== "right" && pref !== "tie") errors.preference = fieldError("invalid_value", 'must be "left", "right" or "tie"');
    if (input.comment !== undefined && input.comment !== null && typeof input.comment !== "string") errors.comment = fieldError("invalid_type", "must be a string", { expected: "string" });
    const leftSide: Side = chooseLeft(cc.id, bc.id);
    const leftIs = leftSide === "A" ? "candidate" : "baseline";
    const conv = (pos: SidePos) => ((pos === "left") === (leftSide === "A") ? cc : bc);

    const corrections: { conversationId: string; criterionId: string; humanVerdict: Verdict }[] = [];
    if (input.corrections !== undefined && !Array.isArray(input.corrections)) errors.corrections = fieldError("invalid_type", "must be a list", { expected: "array" });
    else {
      const seen = new Set<string>();
      (input.corrections ?? []).forEach((raw: any, i: number) => {
        const pos = raw?.side;
        if (pos !== "left" && pos !== "right") return void (errors[`corrections.${i}.side`] = fieldError("invalid_value", 'must be "left" or "right"'));
        if (!VERDICTS.includes(raw.verdict)) return void (errors[`corrections.${i}.verdict`] = fieldError("invalid_value", "must be pass, fail or n/a"));
        const c = conv(pos);
        const graded = typeof raw.criterionId === "string" ? c.judgements.find((j) => j.criterionId === raw.criterionId) : undefined;
        if (!graded) return void (errors[`corrections.${i}.criterionId`] = fieldError("unknown_criterion", "not a judged criterion of that conversation"));
        if (graded.source === "check") return void (errors[`corrections.${i}.criterionId`] = fieldError("check_verdict_not_correctable", "a check verdict cannot be corrected"));
        const key = `${c.id}/${raw.criterionId}`;
        if (seen.has(key)) return void (errors[`corrections.${i}`] = fieldError("duplicate_correction", "duplicate correction"));
        seen.add(key);
        corrections.push({ conversationId: c.id, criterionId: raw.criterionId, humanVerdict: raw.verdict });
      });
    }
    if (Object.keys(errors).length) return { ok: false, reason: "invalid", errors };

    const preference: "A" | "B" | "tie" = pref === "tie" ? "tie" : (pref === "left") === (leftSide === "A") ? "A" : "B";
    const doc: ReviewDoc = {
      schemaVersion: SCHEMA_VERSION,
      scenarioId: cc.scenarioId,
      candidateConversationId: cc.id,
      baselineConversationId: bc.id,
      leftSide,
      preference,
      comment: typeof input.comment === "string" && input.comment.trim() ? input.comment : null,
      reviewerId: input.reviewerId,
      createdAt: new Date().toISOString(),
      corrections,
    };
    // Create-only: the review key is the pair, so a second submit for the pair is refused and the first review stays.
    if (!(await store.putIfAbsent(keys.review(cc.id, bc.id), JSON.stringify(reviewDocSchema.parse(doc), null, 2)))) return { ok: false, reason: "duplicate" };
    const id = `${cc.id}--${bc.id}`;
    return {
      ok: true,
      reveal: {
        reviewId: id,
        reviewerName: await deps.users.nameOf(input.reviewerId),
        preference: preference === "tie" ? "tie" : preference === "A" ? "candidate" : "baseline",
        left: leftIs,
        right: leftIs === "candidate" ? "baseline" : "candidate",
        candidate: { runId: candidate.id, label: candidate.label, model: candidate.model, conversationId: cc.id },
        baseline: { runId: baseline.id, label: baseline.label, model: baseline.model, conversationId: bc.id },
      },
    };
  }

  async function list(candidate: RunDetail, baseline: RunDetail): Promise<ReviewRecord[]> {
    const judge = new Map<string, Verdict>();
    for (const c of [...candidate.conversations, ...baseline.conversations]) for (const j of c.judgements) judge.set(`${c.id}/${j.criterionId}`, j.verdict);
    const found = await rows(candidate, baseline);
    const names = new Map(await Promise.all([...new Set(found.map((r) => r.reviewerId))].map(async (id) => [id, await deps.users.nameOf(id)] as const)));
    return found.map((r) => ({
      id: r.id,
      scenarioId: r.scenarioId,
      candidateConversationId: r.candidateConversationId,
      baselineConversationId: r.baselineConversationId,
      leftWas: r.leftSide === "A" ? "candidate" : "baseline",
      preference: r.preference === "tie" ? "tie" : r.preference === "A" ? "candidate" : "baseline",
      comment: r.comment,
      reviewerId: r.reviewerId,
      reviewerName: names.get(r.reviewerId) ?? null,
      createdAt: r.createdAt,
      corrections: r.corrections.map((c) => {
        const judgeVerdict = judge.get(`${c.conversationId}/${c.criterionId}`) ?? null;
        return { conversationId: c.conversationId, side: c.conversationId === r.candidateConversationId ? "candidate" : "baseline", criterionId: c.criterionId, humanVerdict: c.humanVerdict, judgeVerdict, agrees: judgeVerdict === c.humanVerdict };
      }),
    }));
  }

  return {
    next,
    submit,
    list,
    forScorecard: async (candidate, baseline) =>
      (await rows(candidate, baseline)).map((r) => ({
        id: r.id,
        conversationA: r.candidateConversationId,
        conversationB: r.baselineConversationId,
        preference: r.preference,
        corrections: r.corrections.map((c) => ({ conversationId: c.conversationId, criterionId: c.criterionId, humanVerdict: c.humanVerdict })),
      })),
  };
}
