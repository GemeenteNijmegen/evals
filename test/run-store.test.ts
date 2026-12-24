import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FilesystemBlobStore } from "../src/blob/filesystem.ts";
import { keys } from "../src/blob/keys.ts";
import type { BlobStore } from "../src/blob/store.ts";
import { createDocCache } from "../src/core/doc-cache.ts";
import { runDocSchema, SCHEMA_VERSION, type RunDoc } from "../src/core/documents.ts";
import type { GatewayClient } from "../src/core/gateway.ts";
import { conversationKey, newRunId } from "../src/core/ids.ts";
import { failConversation, markRetrying, playAndGrade } from "../src/core/play-and-grade.ts";
import { resumeRuns } from "../src/core/resume.ts";
import { createRunStore } from "../src/core/run-store.ts";
import { createRunEngine } from "../src/core/run-engine.ts";
import { createPromptStore, createScenarioStore } from "../src/core/store.ts";

/** A scenario whose only criterion is a check, so playing it makes one gateway call (the model under test) and no judge call. */
const scenario = (id: string) => ({
  id,
  title: id,
  category: "support",
  systemPrompt: "assistant",
  user: { persona: "A customer.", goal: "Get help.", opening: ["Hello"], maxTurns: 1 },
  rubric: [{ id: "clean", criterion: "No zzz.", critical: false, check: { type: "notContains", text: "zzz", ignoreCase: false } }],
});
const snapshot = (id: string) => ({ scenarioId: id, scenario: scenario(id), promptFamily: "assistant", promptVersion: "v1", judgePromptVersion: "v1", systemPrompt: "Be nice.", judgeSystemPrompt: "Be nice.", scenarioHash: "h", promptHash: "p" });

const makeRun = (samples = 1): RunDoc =>
  runDocSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    id: newRunId(),
    label: "r",
    model: "m",
    modelParams: {},
    simulator: { model: "sim", params: {} },
    judge: { model: "judge", params: {} },
    samplesPerScenario: samples,
    baselineRunId: null,
    prompt: null,
    scenarios: [snapshot("a"), snapshot("b")],
    createdBy: "local",
    createdAt: new Date().toISOString(),
  });

/** A store that counts reads and writes by key. */
function counting(inner: BlobStore) {
  const gets: string[] = [];
  const puts: string[] = [];
  const store: BlobStore = {
    get: (k) => (gets.push(k), inner.get(k)),
    putIfAbsent: (k, b) => (puts.push(k), inner.putIfAbsent(k, b)),
    putIfMatch: (k, b, e) => (puts.push(k), inner.putIfMatch(k, b, e)),
    put: (k, b) => inner.put(k, b),
    delete: (k) => inner.delete(k),
    list: (p) => inner.list(p),
  };
  return { store, gets, puts };
}

async function setup(samples = 1) {
  const inner = new FilesystemBlobStore(join(await mkdtemp(join(tmpdir(), "run-store-")), "root"));
  const c = counting(inner);
  const run = makeRun(samples);
  await inner.putIfAbsent(keys.run(run.id), JSON.stringify(run));
  let calls = 0;
  const gateway: GatewayClient = {
    complete: async () => {
      calls++;
      return { content: "hi", model: "m", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, cost: 0.01 };
    },
  };
  const warnings: string[] = [];
  const runs = createRunStore({ store: c.store, cache: createDocCache(c.store, { warn: (m) => warnings.push(m) }) });
  return { inner, ...c, run, gateway, calls: () => calls, runs, warnings };
}

describe("playAndGrade stores the conversation create-only", () => {
  it("writes the conversation file; a duplicate job for a finished conversation writes nothing and calls no gateway", async () => {
    const s = await setup();
    const job = { runId: s.run.id, scenarioId: "a", sampleIndex: 0 };
    assert.equal(await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, job), "written");
    const callsAfterFirst = s.calls();
    const putsAfterFirst = s.puts.length;
    assert.equal(callsAfterFirst, 1);
    assert.equal(await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, job), "exists");
    assert.equal(s.calls(), callsAfterFirst);
    assert.equal(s.puts.length, putsAfterFirst, "no write attempted");
    const stored = JSON.parse((await s.inner.get(keys.conversation(s.run.id, "a", 0)))!.body);
    assert.equal(stored.status, "done");
    assert.deepEqual(stored.judgements.map((j: any) => [j.criterionId, j.verdict, j.source]), [["clean", "pass", "check"]]);
  });

  it("a dead-lettered job writes an errored conversation, and does not overwrite an existing file", async () => {
    const s = await setup();
    const job = { runId: s.run.id, scenarioId: "a", sampleIndex: 0 };
    assert.equal(await failConversation(s.store, job, "boom"), "written");
    const stored = JSON.parse((await s.inner.get(keys.conversation(s.run.id, "a", 0)))!.body);
    assert.deepEqual([stored.status, stored.error], ["errored", "boom"]);
    assert.equal(await failConversation(s.store, job, "again"), "exists");
  });

  it("Retry failed marks the errored file retrying (one winner per ETag); playAndGrade then replaces it, and a duplicate is a no-op", async () => {
    const s = await setup();
    const ref = { runId: s.run.id, scenarioId: "a", sampleIndex: 0 };
    await failConversation(s.store, ref, "boom");
    const [errored] = (await s.runs.errored(s.run.id))!;
    assert.equal(await markRetrying(s.store, errored!.ref, errored!.etag, errored!.doc), true);
    assert.equal(await markRetrying(s.store, errored!.ref, errored!.etag, errored!.doc), false, "a second instance loses the race");
    const pending = (await s.runs.getRun(s.run.id))!;
    assert.equal(pending.conversations[0]!.status, "pending");
    assert.equal(pending.status, "running");
    assert.equal(await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, ref), "written");
    assert.equal(JSON.parse((await s.inner.get(keys.conversation(s.run.id, "a", 0)))!.body).status, "done");
    assert.equal(await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, ref), "exists");
    assert.equal(s.calls(), 1);
  });

  it("an errored file is final: a job for it plays nothing", async () => {
    const s = await setup();
    const ref = { runId: s.run.id, scenarioId: "a", sampleIndex: 0 };
    await failConversation(s.store, ref, "boom");
    assert.equal(await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, ref), "exists");
    assert.equal(s.calls(), 0);
  });

  it("a dead-lettered retry turns the retrying file back into errored", async () => {
    const s = await setup();
    const ref = { runId: s.run.id, scenarioId: "a", sampleIndex: 0 };
    await failConversation(s.store, ref, "boom");
    const [e] = (await s.runs.errored(s.run.id))!;
    await markRetrying(s.store, e!.ref, e!.etag, e!.doc);
    assert.equal(await failConversation(s.store, ref, "again"), "written");
    assert.deepEqual((await s.runs.getRun(s.run.id))!.conversations[0]!.error, "again");
  });
});

describe("cancel and resume", () => {
  it("playAndGrade starts nothing for a cancelled run", async () => {
    const s = await setup();
    await s.inner.putIfAbsent(keys.runCancelled(s.run.id), JSON.stringify({ schemaVersion: 1, cancelledBy: "x", cancelledAt: new Date().toISOString() }));
    assert.equal(await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, { runId: s.run.id, scenarioId: "a", sampleIndex: 0 }), "cancelled");
    assert.equal(s.calls(), 0);
    const run = (await s.runs.getRun(s.run.id))!;
    assert.equal(run.status, "cancelled");
    assert.equal(run.progress.status, "cancelled");
  });

  it("resumeRuns enqueues only missing and retrying conversations of runs that are not cancelled", async () => {
    const s = await setup(2);
    const other = makeRun(1);
    await s.inner.putIfAbsent(keys.run(other.id), JSON.stringify(other));
    await s.inner.putIfAbsent(keys.runCancelled(other.id), JSON.stringify({ schemaVersion: 1, cancelledBy: "x", cancelledAt: "t" }));
    await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, { runId: s.run.id, scenarioId: "a", sampleIndex: 0 });
    await failConversation(s.store, { runId: s.run.id, scenarioId: "a", sampleIndex: 1 }, "boom");
    const [e] = (await s.runs.errored(s.run.id))!;
    await markRetrying(s.store, e!.ref, e!.etag, e!.doc);
    const jobs: any[] = [];
    const n = await resumeRuns(s.store, { enqueue: (...js) => void jobs.push(...js) });
    assert.equal(n, 3);
    assert.deepEqual(jobs.map((j) => `${j.runId === s.run.id ? "r" : "other"}:${j.scenarioId}/${j.sampleIndex}`), ["r:a/1", "r:b/0", "r:b/1"]);
  });
});

describe("run store reads through the ETag cache", () => {
  it("derives status from which files exist", async () => {
    const s = await setup(2);
    assert.equal((await s.runs.getRun(s.run.id))!.status, "running");
    for (const scenarioId of ["a", "b"]) for (const sampleIndex of [0, 1]) await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, { runId: s.run.id, scenarioId, sampleIndex });
    const done = (await s.runs.getRun(s.run.id))!;
    assert.equal(done.status, "done");
    assert.deepEqual(done.progress, { runId: s.run.id, status: "done", total: 4, pending: 0, running: 0, done: 4, errored: 0 });
    assert.equal(done.conversations[0]!.id, conversationKey({ runId: s.run.id, scenarioId: "a", sampleIndex: 0 }));
  });

  it("a second read of an unchanged run makes no GET; a retried conversation is re-read under its new ETag", async () => {
    const s = await setup();
    await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, { runId: s.run.id, scenarioId: "a", sampleIndex: 0 });
    await failConversation(s.store, { runId: s.run.id, scenarioId: "b", sampleIndex: 0 }, "boom");
    await s.runs.getRun(s.run.id);
    s.gets.length = 0;
    const again = await s.runs.getRun(s.run.id);
    assert.deepEqual(s.gets, [], "unchanged run: everything from the cache");
    assert.equal(again!.conversations[1]!.status, "errored");

    const e = (await s.runs.errored(s.run.id))![0]!;
    await markRetrying(s.store, e.ref, e.etag, e.doc);
    await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, { runId: s.run.id, scenarioId: "b", sampleIndex: 0 });
    s.gets.length = 0;
    const retried = await s.runs.getRun(s.run.id);
    assert.deepEqual(s.gets, [keys.conversation(s.run.id, "b", 0)], "only the replaced file is read again");
    assert.equal(retried!.conversations[1]!.status, "done");
  });

  it("reports an invalid document and skips it", async () => {
    const s = await setup();
    await s.inner.putIfAbsent(keys.conversation(s.run.id, "a", 0), '{"schemaVersion": 99, "status": "done"}');
    await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, { runId: s.run.id, scenarioId: "b", sampleIndex: 0 });
    const listed = await s.runs.listRuns();
    assert.deepEqual(listed.invalid.map((i) => i.file), [keys.conversation(s.run.id, "a", 0)]);
    assert.match(listed.invalid[0]!.errors.join(" "), /schemaVersion/);
    assert.equal(s.warnings.length, 1);
    const run = (await s.runs.getRun(s.run.id))!;
    assert.deepEqual(run.conversations.map((c) => c.status), ["errored", "done"], "the invalid conversation counts as errored, so the run does not stay running");
    assert.equal(run.status, "done");
    assert.match(run.conversations[0]!.error!, /schemaVersion/);

    // Retry failed offers it and replaces the file (against its ETag); a job then plays it.
    const [e] = (await s.runs.errored(s.run.id))!;
    assert.deepEqual(e!.ref, { runId: s.run.id, scenarioId: "a", sampleIndex: 0 });
    assert.equal(await markRetrying(s.store, e!.ref, e!.etag, e!.doc), true);
    assert.equal((await s.runs.getRun(s.run.id))!.conversations[0]!.status, "pending");
    await playAndGrade({ store: s.store, gateway: s.gateway, run: s.run }, { runId: s.run.id, scenarioId: "a", sampleIndex: 0 });
    assert.deepEqual((await s.runs.getRun(s.run.id))!.conversations.map((c) => c.status), ["done", "done"]);
    await s.inner.put(keys.conversation(s.run.id, "a", 0), '{"schemaVersion": 99, "status": "done"}'); // invalid again for the rest of the test

    // A run.json that does not parse hides the run and is reported too.
    const bad = newRunId();
    await s.inner.putIfAbsent(keys.run(bad), "{not json");
    const again = await s.runs.listRuns();
    assert.deepEqual(again.runs.map((r) => r.id), [s.run.id]);
    assert.ok(again.invalid.some((i) => i.file === keys.run(bad)));
  });
});

describe("several instances on one store", () => {
  it("each resumes the same run and each conversation file is written once", async () => {
    const s = await setup(2);
    const written: string[] = [];
    const store: BlobStore = {
      get: (k) => s.inner.get(k),
      list: (p) => s.inner.list(p),
      put: (k, b) => s.inner.put(k, b),
      delete: (k) => s.inner.delete(k),
      putIfAbsent: async (k, b) => {
        const ok = await s.inner.putIfAbsent(k, b);
        if (ok) written.push(k);
        return ok;
      },
      putIfMatch: async (k, b, e) => {
        const ok = await s.inner.putIfMatch(k, b, e);
        if (ok) written.push(k);
        return ok;
      },
    };
    const config = { concurrency: 2, simulator: { params: {} }, judge: { params: {} }, gateway: {}, store: "", port: 0, host: "", allowUnauthenticated: false, webDir: "" } as any;
    const engines = [0, 1].map(() => createRunEngine({ config, store, scenarios: createScenarioStore(store), prompts: createPromptStore(store), gateway: s.gateway }));
    await Promise.all(engines.map((e) => e.getRun(s.run.id)));
    const done = async () => (await s.runs.getRun(s.run.id))!.status === "done";
    for (let i = 0; i < 200 && !(await done()); i++) await new Promise((r) => setTimeout(r, 10));
    await Promise.all(engines.map((e) => e.close()));
    const files = written.filter((k) => k.includes("/conversations/"));
    assert.equal(files.length, 4);
    assert.equal(new Set(files).size, 4, "no conversation file was written twice");
  });
});
