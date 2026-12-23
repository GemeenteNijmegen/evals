/**
 * Reads runs from the blob store. A run is `runs/<id>/run.json` plus one file per finished conversation; nothing else
 * is stored, so everything here is derived: status (every expected conversation has a file), progress, summaries,
 * and per-version run counts. Lists come from `list(prefix)` and parsed documents from a per-process LRU keyed by
 * `key + ETag` (doc-cache.ts), so re-reading an unchanged run makes no GET.
 */
import { keys } from "../blob/keys.ts";
import type { BlobStore } from "../blob/store.ts";
import { createDocCache, type DocCache } from "./doc-cache.ts";
import { conversationDocSchema, runDocSchema, type ConversationDoc, type RunDoc } from "./documents.ts";
import { conversationKey, type ConversationRef } from "./ids.ts";
import { erroredDoc } from "./play-and-grade.ts";
import type { ConversationDetail, RunDetail, RunProgress, RunSummary } from "./run-types.ts";
import type { InvalidFile } from "./schema.ts";

const FILE = /^runs\/([a-z0-9-]+)\/(run\.json|cancelled\.json|conversations\/([a-z0-9-]+)\/(\d+)\.json)$/;
export const RUN_ID = /^[0-9a-hjkmnp-tv-z]{26}$/;

interface Group {
  runId: string;
  run?: string;
  cancelled: boolean;
  convs: { scenarioId: string; sampleIndex: number; key: string; etag: string }[];
}

/** What is stored of one run: its snapshot and the conversation files that exist and parse. */
export interface LoadedRun {
  run: RunDoc;
  convs: Map<string, { doc: ConversationDoc; etag: string }>;
  invalid: InvalidFile[];
  /** Conversation files that do not parse (or do not match their key): they count as errored, and Retry failed can replace them. */
  broken: Map<string, { etag: string; errors: string[]; ref: ConversationRef }>;
  cancelled: boolean;
}

export interface RunStore {
  listRuns(): Promise<{ runs: RunSummary[]; invalid: InvalidFile[] }>;
  getRun(id: string): Promise<RunDetail | undefined>;
  /** The run snapshot only. */
  getRunDoc(id: string): Promise<RunDoc | undefined>;
  /** How many runs played each version of a family; versions no run played are absent. */
  promptRunCounts(family: string): Promise<Record<string, number>>;
  /** Runs that are not cancelled and have conversations to play: no file yet, or a `retrying` marker (Retry failed). */
  unfinished(): Promise<{ run: RunDoc; missing: ConversationRef[] }[]>;
  /** The errored conversation files of a run, with the ETag each had when read. */
  errored(id: string): Promise<{ ref: ConversationRef; etag: string; doc: ConversationDoc }[] | undefined>;
  /** The conversation file of `ref`, if it exists and parses. */
  getConversation(ref: ConversationRef): Promise<{ doc: ConversationDoc; etag: string } | undefined>;
}

export function createRunStore(deps: {
  store: BlobStore;
  cache?: DocCache;
}): RunStore {
  const { store } = deps;
  const cache = deps.cache ?? createDocCache(store);

  async function groups(prefix: string): Promise<Map<string, Group>> {
    const out = new Map<string, Group>();
    for (const { key, etag } of await store.list(prefix)) {
      const m = FILE.exec(key);
      if (!m) continue;
      const g = out.get(m[1]!) ?? out.set(m[1]!, { runId: m[1]!, cancelled: false, convs: [] }).get(m[1]!)!;
      if (m[2] === "run.json") g.run = etag;
      else if (m[2] === "cancelled.json") g.cancelled = true;
      else if (m[3] !== undefined) g.convs.push({ scenarioId: m[3], sampleIndex: Number(m[4]), key, etag });
    }
    return out;
  }

  async function readRunDoc(g: Group): Promise<{ run: RunDoc } | { invalid: InvalidFile }> {
    const file = keys.run(g.runId);
    if (!g.run) return { invalid: { file, errors: ["missing: conversations exist without a run.json"] } };
    const r = await cache.read(file, runDocSchema, g.run);
    if (r.ok === true) return r.doc.id === g.runId ? { run: r.doc } : { invalid: { file, errors: [`id: "${r.doc.id}" does not match the folder`] } };
    return { invalid: { file, errors: r.ok === false ? r.errors : ["missing"] } };
  }

  async function load(g: Group): Promise<LoadedRun | { bad: InvalidFile }> {
    const head = await readRunDoc(g);
    if ("invalid" in head) return { bad: head.invalid };
    const { run } = head;
    const expected = new Set(run.scenarios.map((s) => s.scenarioId));
    const invalid: InvalidFile[] = [];
    const convs = new Map<string, { doc: ConversationDoc; etag: string }>();
    const broken: LoadedRun["broken"] = new Map();
    const markBroken = (c: Group["convs"][number], errors: string[]) => {
      invalid.push({ file: c.key, errors });
      const ref = { runId: run.id, scenarioId: c.scenarioId, sampleIndex: c.sampleIndex };
      broken.set(conversationKey(ref), { etag: c.etag, errors, ref });
    };
    await Promise.all(
      g.convs
        .filter((c) => expected.has(c.scenarioId) && c.sampleIndex < run.samplesPerScenario)
        .map(async (c) => {
          const r = await cache.read(c.key, conversationDocSchema, c.etag);
          if (r.ok === true) {
            const ok = r.doc.runId === run.id && r.doc.scenarioId === c.scenarioId && r.doc.sampleIndex === c.sampleIndex;
            if (ok) convs.set(conversationKey({ runId: run.id, scenarioId: c.scenarioId, sampleIndex: c.sampleIndex }), { doc: r.doc, etag: r.etag });
            else markBroken(c, ["runId, scenarioId or sampleIndex does not match the file's key"]);
          } else if (r.ok === false) markBroken(c, r.errors);
        }),
    );
    return { run, convs, invalid, broken, cancelled: g.cancelled };
  }

  const scenariosSorted = (run: RunDoc) => [...run.scenarios].sort((a, b) => (a.scenarioId < b.scenarioId ? -1 : a.scenarioId > b.scenarioId ? 1 : 0));

  function conversations(l: LoadedRun): ConversationDetail[] {
    const out: ConversationDetail[] = [];
    for (const s of scenariosSorted(l.run)) {
      for (let sampleIndex = 0; sampleIndex < l.run.samplesPerScenario; sampleIndex++) {
        const id = conversationKey({ runId: l.run.id, scenarioId: s.scenarioId, sampleIndex });
        const f = l.convs.get(id);
        const broken = l.broken.get(id);
        if (!f && broken) {
          out.push({ id, runId: l.run.id, scenarioId: s.scenarioId, sampleIndex, status: "errored", error: `the conversation file is not valid: ${broken.errors.join("; ")}`, turns: [], stopReason: null, reportedModel: null, usage: null, cost: { underTest: null, simulator: null, judge: null }, latencyMs: null, judgements: [] });
          continue;
        }
        if (!f || f.doc.status === "retrying") {
          out.push({ id, runId: l.run.id, scenarioId: s.scenarioId, sampleIndex, status: "pending", error: null, turns: [], stopReason: null, reportedModel: null, usage: null, cost: { underTest: null, simulator: null, judge: null }, latencyMs: null, judgements: [] });
          continue;
        }
        const d = f.doc as ConversationDoc & { status: "done" | "errored" }; // `retrying` was handled above
        out.push({
          id,
          runId: l.run.id,
          scenarioId: s.scenarioId,
          sampleIndex,
          status: d.status,
          error: d.error,
          turns: d.turns,
          stopReason: d.stopReason,
          reportedModel: d.reportedModel,
          usage: d.usage,
          cost: d.cost,
          latencyMs: d.latencyMs,
          judgements: d.judgements.map((j) => ({ criterionId: j.criterionId, verdict: j.verdict, reason: j.reason, source: j.source, detail: (j.detail as ConversationDetail["judgements"][number]["detail"]) ?? null })),
        });
      }
    }
    return out;
  }

  function progressOf(runId: string, convs: ConversationDetail[], cancelled: boolean): RunProgress {
    const p: RunProgress = { runId, status: "done", total: convs.length, pending: 0, running: 0, done: 0, errored: 0 };
    for (const c of convs) p[c.status]++;
    p.status = cancelled ? "cancelled" : p.pending + p.running > 0 ? "running" : "done";
    return p;
  }

  function detailOf(l: LoadedRun): RunDetail {
    const { run } = l;
    const convs = conversations(l);
    const progress = progressOf(run.id, convs, l.cancelled);
    return {
      id: run.id,
      label: run.label,
      model: run.model,
      status: progress.status,
      samplesPerScenario: run.samplesPerScenario,
      baselineRunId: run.baselineRunId,
      prompt: run.prompt,
      promptHash: run.prompt ? (run.scenarios[0]?.promptHash ?? null) : null,
      createdAt: run.createdAt,
      createdBy: run.createdBy,
      progress,
      modelParams: run.modelParams,
      simulator: run.simulator,
      judge: run.judge,
      scenarios: scenariosSorted(run).map(({ scenarioId, scenario, promptFamily, promptVersion, judgePromptVersion, systemPrompt, judgeSystemPrompt, scenarioHash, promptHash }) => ({ scenarioId, scenario, promptFamily, promptVersion, judgePromptVersion, systemPrompt, judgeSystemPrompt, scenarioHash, promptHash })),
      conversations: convs,
    };
  }

  const summaryOf = ({ scenarios: _s, conversations: _c, modelParams: _m, simulator: _si, judge: _j, ...summary }: RunDetail): RunSummary => summary;

  return {
    async listRuns() {
      const loaded = await Promise.all([...(await groups(keys.runsPrefix())).values()].map(load));
      const runs: RunDetail[] = [];
      const invalid: InvalidFile[] = [];
      for (const l of loaded) {
        if ("bad" in l) invalid.push(l.bad);
        else {
          runs.push(detailOf(l));
          invalid.push(...l.invalid);
        }
      }
      runs.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)); // newest first (ULIDs sort by time)
      return { runs: runs.map(summaryOf), invalid };
    },

    async getRun(id) {
      if (!RUN_ID.test(id)) return undefined;
      const g = (await groups(keys.runPrefix(id))).get(id);
      if (!g?.run) return undefined;
      const l = await load(g);
      return "bad" in l ? undefined : detailOf(l);
    },

    async getRunDoc(id) {
      if (!RUN_ID.test(id)) return undefined;
      const g = (await groups(keys.runPrefix(id))).get(id);
      if (!g) return undefined;
      const r = await readRunDoc(g);
      return "run" in r ? r.run : undefined;
    },

    async promptRunCounts(family) {
      const counts: Record<string, number> = {};
      for (const g of (await groups(keys.runsPrefix())).values()) {
        const r = await readRunDoc(g);
        if (!("run" in r)) continue;
        for (const version of new Set(r.run.scenarios.filter((s) => s.promptFamily === family).map((s) => s.promptVersion))) counts[version] = (counts[version] ?? 0) + 1;
      }
      return counts;
    },

    async unfinished() {
      const out: { run: RunDoc; missing: ConversationRef[] }[] = [];
      for (const g of (await groups(keys.runsPrefix())).values()) {
        if (g.cancelled) continue;
        const l = await load(g);
        if ("bad" in l) continue;
        const have = new Set(g.convs.map((c) => `${c.scenarioId}/${c.sampleIndex}`));
        const missing: ConversationRef[] = [];
        for (const s of scenariosSorted(l.run)) {
          for (let sampleIndex = 0; sampleIndex < l.run.samplesPerScenario; sampleIndex++) {
            const retrying = l.convs.get(conversationKey({ runId: l.run.id, scenarioId: s.scenarioId, sampleIndex }))?.doc.status === "retrying";
            if (retrying || !have.has(`${s.scenarioId}/${sampleIndex}`)) missing.push({ runId: l.run.id, scenarioId: s.scenarioId, sampleIndex });
          }
        }
        if (missing.length) out.push({ run: l.run, missing });
      }
      return out;
    },

    async errored(id) {
      if (!RUN_ID.test(id)) return undefined;
      const g = (await groups(keys.runPrefix(id))).get(id);
      if (!g?.run) return undefined;
      const l = await load(g);
      if ("bad" in l) return undefined;
      const fromBroken = [...l.broken.values()].map((b) => ({ ref: b.ref, etag: b.etag, doc: erroredDoc(b.ref, `the conversation file is not valid: ${b.errors.join("; ")}`) }));
      return [...l.convs.values()]
        .filter((c) => c.doc.status === "errored")
        .map((c) => ({ ref: { runId: id, scenarioId: c.doc.scenarioId, sampleIndex: c.doc.sampleIndex }, etag: c.etag, doc: c.doc }))
        .concat(fromBroken)
        .sort((a, b) => (a.ref.scenarioId < b.ref.scenarioId ? -1 : a.ref.scenarioId > b.ref.scenarioId ? 1 : a.ref.sampleIndex - b.ref.sampleIndex));
    },

    async getConversation(ref) {
      const r = await cache.read(keys.conversation(ref.runId, ref.scenarioId, ref.sampleIndex), conversationDocSchema);
      return r.ok === true ? { doc: r.doc, etag: r.etag } : undefined;
    },
  };
}
