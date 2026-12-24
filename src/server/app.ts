import express from "express";
import type { BlobStore } from "../blob/store.ts";
import { RegexTimeoutError } from "../core/bounded-regex.ts";
import { unknownParams, unknownParamsError } from "../core/model-params.ts";
import { MAX_PATTERN_LENGTH } from "../core/schema.ts";
import { chooseRoleModels, ConfigError, isLoopbackHost, requireGateway, type AppConfig } from "../core/config.ts";
import { createGatewayClient, GatewayError, listModels } from "../core/gateway.ts";
import { JudgeOutputError } from "../core/judge.ts";
import { QueueError, RunInputError } from "../core/run-engine.ts";
import { parseConversationKey } from "../core/ids.ts";
import { RUN_ID } from "../core/run-store.ts";
import { compareConversations, DifferentScenariosError } from "../core/compare.ts";
import { promptStateReader, runWithState, summariesWithState, summaryState } from "../core/prompt-state.ts";
import { computeScorecard, IncomparableRunsError } from "../core/scorecard.ts";
import type { ChooseLeft } from "../core/review-queue.ts";
import { csrfGuard, localIdentity, logoutCsrfGuard, oidcIdentity } from "./identity.ts";
import { authRoutes, type OidcProvider } from "./oidc.ts";
import { createSessionService } from "../core/sessions.ts";
import { createServices } from "../core/services.ts";
import { resolveSystemPrompts } from "../core/prompt-resolution.ts";
import { tryIt } from "../core/try-it.ts";
import type { PersonRef, PromptFamilyResponse, PromptsResponse, PromptVersionResponse, ScenarioResponse, ScenariosResponse } from "../core/schema.ts";
import type { SaveResult, Stamp } from "../core/store.ts";
import { apiError, fieldError, type ErrorCode, type ErrorParams, type FieldErrors, type Subject } from "../core/errors.ts";

/** Sends `{ error: { code, params? }, message }` (see core/errors.ts); `extra` adds sibling fields such as `defaults`. */
const fail = (res: express.Response, status: number, code: ErrorCode, message: string, params?: ErrorParams, extra: object = {}) =>
  res.status(status).json({ ...apiError(code, message, params), ...extra });
const invalid = (res: express.Response, errors: FieldErrors) => res.status(422).json({ errors });
/** The ETag of a stored file as a strong HTTP validator. */
const etagHeader = (etag: string) => `"${etag}"`;
/** The validator a save sends in `If-Match` (quotes and weak prefix stripped); undefined when absent. */
const ifMatchOf = (req: express.Request): string | undefined => req.headers["if-match"]?.replace(/^W\//, "").replace(/^"|"$/g, "") || undefined;
/**
 * The `If-Match` of a content save. Without one the save would silently overwrite whatever is stored, so the request is
 * answered 428 here and `undefined` returned: the caller stops.
 */
const requireIfMatch = (req: express.Request, res: express.Response): string | undefined => {
  const etag = ifMatchOf(req);
  if (!etag) fail(res, 428, "if_match_required", "this save needs an If-Match header with the ETag of the version being edited");
  return etag;
};
const notFound = (res: express.Response, what: Subject) => fail(res, 404, "not_found", `${what} not found`, { what });

/** Hostname part of a Host header ("localhost:3000" -> "localhost", "[::1]:3000" -> "[::1]"); "" when missing or malformed. */
function hostnameOf(header: string | undefined): string {
  if (!header) return "";
  try {
    return new URL(`http://${header}`).hostname;
  } catch {
    return "";
  }
}

/** The Express app plus `shutdown()`, which stops the run engine and closes the database. */
export type EvalsApp = express.Express & { shutdown(): Promise<void> };

export function createApp(config: AppConfig, opts: { chooseLeft?: ChooseLeft; store?: BlobStore; oidc?: OidcProvider } = {}): EvalsApp {
  const services = createServices(config, { chooseLeft: opts.chooseLeft, store: opts.store });
  const { scenarios: store, prompts, engine, reviews, close } = services;
  if (config.oidc && !opts.oidc) throw new Error("auth mode needs the discovered OIDC provider: pass `oidc: await discoverOidc(config.oidc)`");
  const app = express() as EvalsApp;
  app.shutdown = close;
  // No page may show the app in a frame: it could lay the app under its own content and catch clicks.
  app.use((_req, res, next) => {
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    res.setHeader("X-Frame-Options", "DENY");
    next();
  });
  // DNS-rebinding guard, before all routes so it covers static files too: a page on evil.example that resolves to 127.0.0.1 still
  // sends `Host: evil.example`. Off only with the explicit ALLOW_UNAUTHENTICATED override.
  if (!config.allowUnauthenticated && !config.oidc) {
    app.use((req, res, next) => {
      if (isLoopbackHost(hostnameOf(req.headers.host))) return next();
      fail(res, 403, "host_not_allowed", "host not allowed: this app only answers to localhost, 127.0.0.1 and [::1]");
    });
  }
  app.use(express.json());
  // The identity seam: sets `req.user` before every route. Local mode always resolves to the seeded `local` user; auth
  // mode resolves the session cookie (the /auth/* login routes come first, outside it).
  if (config.oidc && opts.oidc) {
    const sessions = createSessionService(services.blobs, config.oidc.sessionTtlHours);
    sessions.sweep().catch((e) => console.warn(`warning: could not sweep expired sessions: ${(e as Error).message}`));
    app.use("/auth/logout", logoutCsrfGuard(config.oidc, sessions));
    app.use(authRoutes({ config: config.oidc, provider: opts.oidc, users: services.users, sessions, webDir: config.webDir }));
    app.use(oidcIdentity({ sessions, users: services.users }));
    app.use(csrfGuard(config.oidc));
  } else {
    app.use(localIdentity(services.users));
  }
  // Auth mode adds the session's CSRF token; local mode serves the bare user.
  app.get("/api/me", (req, res) => res.json(req.csrfToken ? { ...req.user, csrfToken: req.csrfToken } : req.user));

  app.get("/api/scenarios", async (_req, res) => {
    const { scenarios, invalid } = await store.list();
    const body: ScenariosResponse = {
      scenarios: scenarios.map(({ id, title, category, systemPrompt }) => ({ id, title, category, systemPrompt })),
      invalid,
    };
    res.json(body);
  });

  const reply = (res: express.Response, r: SaveResult<unknown>, okStatus: number, what: Subject) => {
    if (r.ok) {
      if (r.etag) res.setHeader("ETag", etagHeader(r.etag));
      return res.status(okStatus).json(r.value);
    }
    if (r.reason === "invalid") return invalid(res, r.errors);
    if (r.reason === "conflict") return fail(res, 409, "edit_conflict", `${what} was changed since it was loaded`, { what });
    if (r.reason === "exists") return fail(res, 409, "already_exists", `${what} already exists`, { what });
    return notFound(res, what);
  };

  /** A stamp as response fields: `updatedBy`/`updatedAt` or `currentBy`/`currentAt`, with the user's name resolved. */
  async function attribution<K extends "updated" | "current">(prefix: K, stamp: Stamp | undefined) {
    if (!stamp) return {};
    const by = { id: stamp.by, name: await services.users.nameOf(stamp.by) };
    return { [`${prefix}By`]: by, [`${prefix}At`]: stamp.at } as Record<`${K}By`, PersonRef> & Record<`${K}At`, string>;
  }

  app.get("/api/scenarios/:id", async (req, res) => {
    const entry = await store.getEntry(req.params.id);
    if (!entry) return notFound(res, "scenario");
    res.setHeader("ETag", etagHeader(entry.etag));
    const body: ScenarioResponse = { ...entry.scenario, ...(await attribution("updated", entry.updated)) };
    res.json(body);
  });
  /** A scenario read back from GET carries `updatedBy`/`updatedAt`; saving it unchanged must work, so they are dropped, never stored. */
  const withoutAttribution = (body: unknown) => {
    if (typeof body !== "object" || body === null) return body;
    const { updatedBy: _by, updatedAt: _at, ...scenario } = body as Record<string, unknown>;
    return scenario;
  };
  app.post("/api/scenarios", async (req, res) => reply(res, await store.create(withoutAttribution(req.body), req.user.id), 201, "scenario"));
  app.put("/api/scenarios/:id", async (req, res) => {
    const ifMatch = requireIfMatch(req, res);
    if (ifMatch) reply(res, await store.update(req.params.id, withoutAttribution(req.body), req.user.id, ifMatch), 200, "scenario");
  });

  // Prompt families and their versions.
  const scenarioCounts = async () => {
    const { scenarios } = await store.list();
    const counts = new Map<string, number>();
    for (const sc of scenarios) counts.set(sc.systemPrompt, (counts.get(sc.systemPrompt) ?? 0) + 1);
    return counts;
  };
  const familyResponse = async (id: string): Promise<(PromptFamilyResponse & { etag: string }) | undefined> => {
    const entry = await prompts.getFamilyEntry(id);
    if (!entry) return undefined;
    const f = entry.family;
    const runCounts = await services.promptRunCounts(id);
    return {
      ...f,
      versions: f.versions.map((v) => ({ ...v, runCount: runCounts[v.id] ?? 0 })),
      scenarioCount: (await scenarioCounts()).get(id) ?? 0,
      nextVersionId: (await prompts.nextVersionId(id))!,
      ...(await attribution("current", entry.adopted)),
      etag: entry.etag,
    };
  };
  /** Sends a family (its manifest ETag as the `ETag` header, not in the body). */
  const sendFamily = (res: express.Response, f: PromptFamilyResponse & { etag: string }) => {
    const { etag, ...body } = f;
    res.setHeader("ETag", etagHeader(etag)).json(body);
  };
  const versionResponse = async (family: string, version: string): Promise<(PromptVersionResponse & { etag: string }) | undefined> => {
    const f = await prompts.getFamily(family);
    const entry = await prompts.getVersionEntry(family, version);
    if (!f || !entry) return undefined;
    const runCount = (await services.promptRunCounts(family))[version] ?? 0;
    const notes = f.versions.find((v) => v.id === version)?.notes;
    return { family, id: version, content: entry.content, ...(notes ? { notes } : {}), ...(await attribution("updated", entry.updated)), current: f.current === version, runCount, used: runCount > 0, etag: entry.etag };
  };
  app.get("/api/prompts", async (_req, res) => {
    const { families, invalid } = await prompts.list();
    const counts = await scenarioCounts();
    const body: PromptsResponse = {
      prompts: families.map((f) => f.id),
      families: families.map((f) => ({ ...f, scenarioCount: counts.get(f.id) ?? 0 })),
      invalid,
    };
    res.json(body);
  });
  app.post("/api/prompts", async (req, res) => {
    const { id, content, title, description, category } = req.body ?? {};
    const r = await prompts.createFamily(id, content, { title, description, category }, req.user.id);
    reply(res, r.ok ? { ok: true, value: { id: r.value.family, content: r.value.content }, etag: r.etag } : r, 201, "prompt");
  });
  app.get("/api/prompts/:family", async (req, res) => {
    const f = await familyResponse(req.params.family);
    if (!f) return notFound(res, "prompt");
    sendFamily(res, f);
  });
  app.put("/api/prompts/:family", async (req, res) => {
    const ifMatch = requireIfMatch(req, res);
    if (!ifMatch) return;
    const r = await prompts.updateDetails(req.params.family, req.body, ifMatch);
    if (!r.ok) return reply(res, r, 200, "prompt");
    sendFamily(res, (await familyResponse(req.params.family))!);
  });
  app.put("/api/prompts/:family/current", async (req, res) => {
    const ifMatch = requireIfMatch(req, res);
    if (!ifMatch) return;
    const r = await prompts.setCurrent(req.params.family, String(req.body?.version ?? ""), req.user.id, ifMatch);
    if (!r.ok) return reply(res, r, 200, "version");
    sendFamily(res, (await familyResponse(req.params.family))!);
  });
  app.post("/api/prompts/:family/versions", async (req, res) => {
    const ifMatch = requireIfMatch(req, res);
    if (!ifMatch) return;
    const { id, from, notes } = req.body ?? {};
    const r = await prompts.createVersion(req.params.family, { id, from, notes }, req.user.id, ifMatch);
    reply(res, r.ok ? { ok: true, value: { family: r.value.family, id: r.value.id, content: r.value.content }, etag: r.etag } : r, 201, "version");
  });
  app.get("/api/prompts/:family/versions/:version", async (req, res) => {
    const v = await versionResponse(req.params.family, req.params.version);
    if (!v) return notFound(res, "version");
    const { etag, ...body } = v;
    res.setHeader("ETag", etagHeader(etag)).json(body);
  });
  app.put("/api/prompts/:family/versions/:version", async (req, res) => {
    const ifMatch = requireIfMatch(req, res);
    if (!ifMatch) return;
    const r = await prompts.updateVersion(req.params.family, req.params.version, req.body?.content, req.user.id, ifMatch);
    if (!r.ok) return reply(res, r, 200, "version");
    const { etag, ...body } = (await versionResponse(req.params.family, req.params.version))!;
    res.setHeader("ETag", etagHeader(etag)).json(body);
  });

  // Models the gateway offers, plus the .env defaults for the simulator and judge (null when unset).
  app.get("/api/models", async (_req, res) => {
    const defaults = { simulator: config.simulator.model ?? null, judge: config.judge.model ?? null };
    try {
      res.json({ models: await listModels(requireGateway(config)), defaults });
    } catch (e) {
      if (e instanceof ConfigError) return fail(res, 503, "config_error", e.message, { detail: e.message }, { defaults });
      if (e instanceof GatewayError) return fail(res, 502, "gateway_error", e.message, { detail: e.message }, { defaults });
      throw e;
    }
  });

  // Try it: plays and judges one conversation for the scenario in the body (saved or not). Nothing is stored.
  app.post("/api/try", async (req, res) => {
    const { scenario, model, params = {}, version, simulatorModel, judgeModel } = req.body ?? {};
    if (typeof model !== "string" || !model.trim()) return invalid(res, { model: fieldError("required", "choose a model") });
    const roles = chooseRoleModels(config, { simulatorModel, judgeModel });
    if (Object.keys(roles.errors).length) return invalid(res, roles.errors);
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return invalid(res, { params: fieldError("invalid_type", "must be a JSON object", { expected: "object" }) });
    }
    const unknown = unknownParams(params);
    if (unknown.length) return invalid(res, { params: unknownParamsError(unknown) });
    const v = await store.validate(scenario);
    if (!v.ok) return invalid(res, v.errors);
    const family = await prompts.getFamily(v.value.systemPrompt);
    if (version !== undefined && version !== null && version !== "" && !family?.versions.some((x) => x.id === version)) {
      const familyId = v.value.systemPrompt;
      return invalid(res, { version: fieldError("unknown_version", `version "${version}" does not exist in prompt family "${familyId}"`, { version: String(version), family: familyId }) });
    }
    try {
      const gateway = requireGateway(config);
      const { systemPrompt, judgeSystemPrompt } = await resolveSystemPrompts(prompts, v.value.systemPrompt, version ? String(version) : undefined);
      const result = await tryIt({
        gateway: createGatewayClient(gateway),
        scenario: v.value,
        systemPrompt,
        judgeSystemPrompt,
        underTest: { model: model.trim(), params },
        simulator: roles.simulator,
        judge: roles.judge,
      });
      res.json(result);
    } catch (e) {
      if (e instanceof ConfigError) return fail(res, 503, "config_error", e.message, { detail: e.message });
      if (e instanceof RegexTimeoutError) {
        const i = v.value.rubric.findIndex((c) => c.check && "pattern" in c.check && c.check.pattern === e.pattern);
        if (i < 0) throw e;
        return invalid(res, { [`rubric.${i}.check.pattern`]: fieldError("pattern_too_complex", e.message, { max: MAX_PATTERN_LENGTH }) });
      }
      if (e instanceof GatewayError || e instanceof JudgeOutputError) return fail(res, 502, "gateway_error", e.message, { detail: e.message });
      throw e;
    }
  });

  app.get("/api/runs", async (_req, res) => {
    const { runs, invalid } = await engine.listRuns();
    res.json({ runs: await summariesWithState(prompts, services.users, runs), invalid });
  });

  app.post("/api/runs", async (req, res) => {
    const b = req.body ?? {};
    try {
      const { id, baselineId } = await engine.createRun(
        {
          label: b.label,
          model: b.model,
          params: b.params,
          simulatorModel: b.simulatorModel ?? undefined,
          judgeModel: b.judgeModel ?? undefined,
          category: b.category || undefined,
          samplesPerScenario: b.samplesPerScenario,
          baselineRunId: b.baselineRunId ?? null,
          // `?? undefined`: a JSON null means "not given" (null is not a valid CreateRunInput value).
          prompt: b.prompt ?? undefined,
          compareVersion: b.compareVersion ?? undefined,
        },
        req.user.id,
      );
      // `id` is always the run the request describes (the tested run with compareVersion); `baselineId` is the paired comparison run, else null.
      res.status(201).json({ id, baselineId });
    } catch (e) {
      if (e instanceof RunInputError) return invalid(res, e.errors);
      if (e instanceof QueueError) return fail(res, 503, "queue_error", e.message, { detail: e.detail });
      if (e instanceof ConfigError) return fail(res, 503, "config_error", e.message, { detail: e.message });
      throw e;
    }
  });

  app.get("/api/runs/:id", async (req, res) => {
    const run = await engine.getRun(req.params.id);
    if (!run) return notFound(res, "run");
    res.json(await runWithState(prompts, services.users, run));
  });

  // Scorecard: candidate vs baseline (defaults to the candidate's stored baseline run; none = candidate-only).
  app.get("/api/scorecard", async (req, res) => {
    const id = (v: unknown) => (typeof v === "string" && RUN_ID.test(v) ? v : null);
    if (req.query.candidate === undefined) return fail(res, 400, "bad_request", "candidate is required");
    const candidateId = id(req.query.candidate);
    if (candidateId === null) return fail(res, 400, "bad_request", "candidate must be a run id");
    const candidate = await engine.getRun(candidateId);
    if (!candidate) return fail(res, 404, "not_found", "candidate run not found", { what: "candidate" });
    let baselineId: string | null = candidate.baselineRunId;
    if (req.query.baseline === "" || req.query.baseline === "none") baselineId = null; // explicit candidate-only
    else if (req.query.baseline !== undefined) {
      baselineId = id(req.query.baseline);
      if (baselineId === null) return fail(res, 400, "bad_request", "baseline must be a run id");
    }
    const baseline = baselineId === null ? null : await engine.getRun(baselineId);
    if (baselineId !== null && !baseline) return fail(res, 404, "not_found", "baseline run not found", { what: "baseline" });
    try {
      const card = computeScorecard({ candidate, baseline, reviews: baseline ? await reviews.forScorecard(candidate, baseline) : [] });
      const reader = promptStateReader(prompts);
      res.json({
        ...card,
        candidate: { ...card.candidate, promptState: await summaryState(reader, candidate), startedBy: await services.users.nameOf(candidate.createdBy) },
        baseline: card.baseline && baseline ? { ...card.baseline, promptState: await summaryState(reader, baseline), startedBy: await services.users.nameOf(baseline.createdBy) } : null,
      });
    } catch (e) {
      if (e instanceof IncomparableRunsError) return fail(res, 409, "incomparable_runs", e.message, e.differences);
      throw e;
    }
  });

  // Side-by-side: two conversations of the same scenario (see core/compare.ts for the semantics).
  app.get("/api/compare", async (req, res) => {
    type Run = NonNullable<Awaited<ReturnType<typeof engine.getRun>>>;
    const found: Record<string, { run: Run; conversation: Run["conversations"][number] }> = {};
    const refs: Record<string, ReturnType<typeof parseConversationKey>> = {};
    for (const k of ["a", "b"] as const) {
      if (req.query[k] === undefined) return fail(res, 400, "bad_request", `${k} is required`);
      refs[k] = parseConversationKey(req.query[k]);
      if (!refs[k]) return fail(res, 400, "bad_request", `${k} must be a conversation id`);
    }
    for (const k of ["a", "b"] as const) {
      const run = await engine.getRun(refs[k]!.runId);
      const conversation = run?.conversations.find((c) => c.id === req.query[k]);
      if (!run || !conversation) return fail(res, 404, "not_found", `conversation ${k} not found`, { what: "conversation" });
      found[k] = { run, conversation };
    }
    try {
      res.json(compareConversations(found.a!, found.b!));
    } catch (e) {
      if (e instanceof DifferentScenariosError) return fail(res, 422, "different_scenarios", e.message, { a: e.a, b: e.b });
      throw e;
    }
  });

  // Blind review queue. Run ids are request parameters; responses of `next` never identify the sides.
  const runPair = async (candidateRaw: unknown, baselineRaw: unknown) => {
    const parse = (v: unknown) => (typeof v === "string" && RUN_ID.test(v) ? v : null);
    const cId = parse(candidateRaw);
    const bId = parse(baselineRaw);
    if (cId === null || bId === null) return { ok: false, status: 400, code: "bad_request", message: "candidate and baseline must be run ids" } as const;
    if (cId === bId) return { ok: false, status: 422, code: "same_run", message: "candidate and baseline must be different runs" } as const;
    const candidate = await engine.getRun(cId);
    const baseline = await engine.getRun(bId);
    if (!candidate || !baseline) return { ok: false, status: 404, code: "not_found", message: "run not found", params: { what: "run" } } as const;
    return { ok: true, candidate, baseline } as const;
  };
  const pairFail = (res: express.Response, p: Extract<Awaited<ReturnType<typeof runPair>>, { ok: false }>) =>
    fail(res, p.status, p.code, p.message, "params" in p ? p.params : undefined);

  app.get("/api/review/next", async (req, res) => {
    const p = await runPair(req.query.candidate, req.query.baseline);
    if (!p.ok) return pairFail(res, p);
    res.json(await reviews.next(p.candidate, p.baseline));
  });

  app.post("/api/review", async (req, res) => {
    const b = req.body ?? {};
    const p = await runPair(b.candidate, b.baseline);
    if (!p.ok) return pairFail(res, p);
    const r = await reviews.submit({ candidateRunId: p.candidate.id, baselineRunId: p.baseline.id, token: b.token, preference: b.preference, comment: b.comment, corrections: b.corrections, reviewerId: req.user.id }, p.candidate, p.baseline);
    if (r.ok) return res.status(201).json(r.reveal);
    if (r.reason === "invalid") return invalid(res, r.errors);
    if (r.reason === "duplicate") return fail(res, 409, "already_reviewed", "this pair has already been reviewed", undefined, { next: await reviews.next(p.candidate, p.baseline) });
    notFound(res, "pair");
  });

  app.get("/api/reviews", async (req, res) => {
    const p = await runPair(req.query.candidate, req.query.baseline);
    if (!p.ok) return pairFail(res, p);
    res.json({ reviews: await reviews.list(p.candidate, p.baseline) });
  });

  // Retry failed: replays only the errored conversations of a finished run.
  app.post("/api/runs/:id/retry-failed", async (req, res) => {
    let r;
    try {
      r = await engine.retryFailed(req.params.id);
    } catch (e) {
      if (!(e instanceof QueueError)) throw e;
      return fail(res, 503, "queue_error", e.message, { detail: e.detail });
    }
    if (r.ok) return res.status(202).json({ retried: r.count });
    if (r.reason === "not_found") return notFound(res, "run");
    if (r.reason === "running") return fail(res, 409, "run_running", "run is still running");
    if (r.reason === "cancelled") return fail(res, 409, "run_cancelled", "run was cancelled");
    fail(res, 409, "run_has_no_failures", "run has no errored conversations");
  });

  // Cancel: no new conversations start; those in flight stop before their next turn.
  app.post("/api/runs/:id/cancel", async (req, res) => {
    const r = await engine.cancel(req.params.id, req.user.id);
    if (r.ok) return res.json({ cancelled: true });
    if (r.reason === "not_found") return notFound(res, "run");
    fail(res, 409, "run_not_running", "run has already finished");
  });

  app.use("/api", (_req, res) => {
    notFound(res, "route");
  });

  app.use(express.static(config.webDir));

  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err.status && err.status < 500 ? err.status : 500;
    if (status < 500) return fail(res, status, "invalid_body", "invalid request body");
    fail(res, status, "internal_error", "internal error");
  });
  return app;
}
