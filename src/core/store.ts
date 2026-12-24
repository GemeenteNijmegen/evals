import { MAX_ID_LENGTH, MAX_NOTE_LENGTH, scenarioLimitErrors, tooLong } from "./limits.ts";
import { parse, stringify } from "yaml";
import { keys } from "../blob/keys.ts";
import type { BlobStore } from "../blob/store.ts";
import { fieldError, type FieldError, type FieldErrors } from "./errors.ts";
import { fieldErrorsFromZod } from "./field-errors.ts";
import { promptIdSchema, promptManifestSchema, scenarioSchema, type InvalidFile, type PromptFamily, type Scenario } from "./schema.ts";

export interface ScenarioListing {
  scenarios: Scenario[];
  invalid: InvalidFile[];
}

export type { FieldErrors };

/**
 * Outcome of a save. `conflict`: the file changed since the caller read it (their ETag is stale), nothing was written.
 * `etag` is the new ETag of the file that was written.
 */
export type SaveResult<T> =
  | { ok: true; value: T; etag?: string }
  | { ok: false; reason: "invalid"; errors: FieldErrors }
  | { ok: false; reason: "exists" | "not-found" | "conflict" };

/** Who changed a content file and when; kept in the file's sidecar blob (see `keys.contentMeta`). */
export interface Stamp {
  by: string;
  at: string;
}

/** Reads a sidecar; undefined when the file has none (hand-made) or it is unreadable. */
async function readStamp(blobs: BlobStore, contentKey: string): Promise<Stamp | undefined> {
  try {
    const got = await blobs.get(keys.contentMeta(contentKey));
    const doc = got && JSON.parse(got.body);
    return doc && typeof doc.by === "string" && typeof doc.at === "string" ? { by: doc.by, at: doc.at } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Writes the sidecar after the content write succeeded. It is a separate blob, so the content's ETag (the edit-conflict
 * guard) is untouched; a failure here must not turn a saved edit into an error, so it is logged and dropped.
 */
async function writeStamp(blobs: BlobStore, contentKey: string, by: string): Promise<void> {
  try {
    await blobs.put(keys.contentMeta(contentKey), JSON.stringify({ by, at: new Date().toISOString() }));
  } catch (e) {
    console.warn(`could not record who changed ${contentKey}: ${(e as Error).message}`);
  }
}

const SCENARIOS = keys.scenariosPrefix();
const PROMPTS = keys.promptsPrefix();

/** Reads and writes scenario files in the blob store. Invalid files are reported, never silently dropped. */
export function createScenarioStore(blobs: BlobStore) {
  interface Loaded {
    scenarios: Scenario[];
    invalid: InvalidFile[];
    byId: Map<string, { file: string; key: string; etag: string; scenario: Scenario }>;
  }

  async function load(): Promise<Loaded> {
    const listed = (await blobs.list(SCENARIOS)).filter((k) => /^[^/]+\.ya?ml$/.test(k.key.slice(SCENARIOS.length))).sort((a, b) => a.key.localeCompare(b.key));
    const scenarios: Scenario[] = [];
    const invalid: InvalidFile[] = [];
    const byId: Loaded["byId"] = new Map();
    for (const { key } of listed) {
      const file = key.slice(SCENARIOS.length);
      const got = await blobs.get(key);
      if (!got) continue;
      let raw: unknown;
      try {
        raw = parse(got.body);
      } catch (e) {
        invalid.push({ file, errors: [`YAML parse error: ${(e as Error).message}`] });
        continue;
      }
      const result = scenarioSchema.safeParse(raw);
      if (!result.success) {
        invalid.push({ file, errors: result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) });
        continue;
      }
      const prior = byId.get(result.data.id);
      if (prior) {
        invalid.push({ file, errors: [`id: duplicate scenario id "${result.data.id}" (also in ${prior.file})`] });
        continue;
      }
      byId.set(result.data.id, { file, key, etag: got.etag, scenario: result.data });
      scenarios.push(result.data);
    }
    return { scenarios, invalid, byId };
  }

  const prompts = createPromptStore(blobs);

  /** Validates against the shared schema plus the system prompt reference. */
  async function validate(input: unknown): Promise<{ ok: true; value: Scenario } | { ok: false; errors: FieldErrors }> {
    const over = scenarioLimitErrors(input);
    if (Object.keys(over).length) return { ok: false, errors: over };
    const parsed = scenarioSchema.safeParse(input);
    if (!parsed.success) return { ok: false, errors: fieldErrorsFromZod(parsed.error.issues, input) };
    if ((await prompts.getFamily(parsed.data.systemPrompt)) === undefined) {
      const family = parsed.data.systemPrompt;
      return { ok: false, errors: { systemPrompt: fieldError("unknown_prompt_family", `prompt family "${family}" does not exist`, { family }) } };
    }
    return { ok: true, value: parsed.data };
  }

  return {
    async list(): Promise<ScenarioListing> {
      const { scenarios, invalid } = await load();
      return { scenarios, invalid };
    },

    async get(id: string): Promise<Scenario | undefined> {
      return (await load()).byId.get(id)?.scenario;
    },

    /** The scenario with the ETag of the file it lives in (sent as `ETag`, expected back as `If-Match`). */
    async getEntry(id: string): Promise<{ scenario: Scenario; etag: string; updated?: Stamp } | undefined> {
      const hit = (await load()).byId.get(id);
      if (!hit) return undefined;
      const updated = await readStamp(blobs, hit.key);
      return { scenario: hit.scenario, etag: hit.etag, ...(updated ? { updated } : {}) };
    },

    validate,

    /** Creates `<id>.yaml`. Refuses an id that already exists in any file. */
    async create(input: unknown, by: string): Promise<SaveResult<Scenario>> {
      const v = await validate(input);
      if (!v.ok) return { ok: false, reason: "invalid", errors: v.errors };
      // Only here: the id of an existing scenario can't be changed.
      if (v.value.id.length > MAX_ID_LENGTH) return { ok: false, reason: "invalid", errors: { id: tooLong(MAX_ID_LENGTH) } };
      const { byId, invalid } = await load();
      const taken = byId.has(v.value.id) || invalid.some((f) => f.file.replace(/\.ya?ml$/, "") === v.value.id);
      if (taken) return { ok: false, reason: "exists" };
      const key = keys.scenario(v.value.id);
      if (!(await blobs.putIfAbsent(key, toYaml(v.value)))) return { ok: false, reason: "exists" };
      await writeStamp(blobs, key, by);
      return { ok: true, value: v.value, etag: (await blobs.get(key))?.etag };
    },

    /**
     * Rewrites the whole file the scenario currently lives in. The id is immutable. With `ifMatch` the save only
     * happens if the file still has that ETag; without it, if the file is unchanged since this call read it.
     */
    async update(id: string, input: unknown, by: string, ifMatch?: string): Promise<SaveResult<Scenario>> {
      const hit = (await load()).byId.get(id);
      if (!hit) return { ok: false, reason: "not-found" };
      const v = await validate(input);
      if (!v.ok) return { ok: false, reason: "invalid", errors: v.errors };
      if (v.value.id !== id) return { ok: false, reason: "invalid", errors: { id: fieldError("id_immutable", "id cannot be changed") } };
      if (!(await blobs.putIfMatch(hit.key, toYaml(v.value), ifMatch ?? hit.etag))) return { ok: false, reason: "conflict" };
      await writeStamp(blobs, hit.key, by);
      return { ok: true, value: v.value, etag: (await blobs.get(hit.key))?.etag };
    },
  };
}

export interface PromptEntry {
  family: string;
  id: string;
  content: string;
}

export interface PromptListing {
  families: PromptFamily[];
  invalid: InvalidFile[];
}

/**
 * Prompts live in families: `content/prompts/<family>/prompt.yaml` plus one Markdown file per version
 * (`<version>.md`, sent to the model unchanged). Anything that is not a valid family is reported, never dropped.
 */
export function createPromptStore(blobs: BlobStore) {
  const familyPrefix = (family: string) => `${PROMPTS}${family}/`;

  /** The family in `files` (names inside its folder), with the ETag of its manifest. */
  async function loadFamily(id: string, files: string[]): Promise<{ family: PromptFamily; etag: string } | { invalid: InvalidFile }> {
    const manifestFile = `${id}/prompt.yaml`;
    const bad = (...errors: string[]) => ({ invalid: { file: manifestFile, errors } });
    if (!promptIdSchema.safeParse(id).success) {
      return { invalid: { file: id, errors: ["folder name must be lowercase letters, digits and dashes"] } };
    }
    const mdFiles = files.filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
    const badNames = mdFiles.filter((v) => !promptIdSchema.safeParse(v).success);
    if (badNames.length) {
      return { invalid: { file: `${id}/${badNames[0]}.md`, errors: ["version file name must be lowercase letters, digits and dashes"] } };
    }
    const got = await blobs.get(keys.promptMeta(id));
    if (!got) return bad("missing: a family needs a prompt.yaml");
    let doc: unknown;
    try {
      doc = parse(got.body);
    } catch (e) {
      return bad(`YAML parse error: ${(e as Error).message}`);
    }
    const result = promptManifestSchema.safeParse(doc);
    if (!result.success) return bad(...result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
    const m = result.data;
    const errors: string[] = [];
    const have = new Set(mdFiles);
    m.versions.forEach((v, i) => {
      if (!have.has(v.id)) errors.push(`versions.${i}: version "${v.id}" has no file ${v.id}.md`);
    });
    if (!have.has(m.current)) errors.push(`current: version "${m.current}" has no file ${m.current}.md`);
    if (errors.length) return bad(...errors);
    const listed = new Set(m.versions.map((v) => v.id));
    const unlisted = mdFiles.filter((v) => !listed.has(v)).sort();
    const family: PromptFamily = {
      id,
      title: m.title,
      ...(m.description ? { description: m.description } : {}),
      category: m.category,
      current: m.current,
      versions: [...m.versions.map((v) => ({ id: v.id, ...(v.notes ? { notes: v.notes } : {}) })), ...unlisted.map((v) => ({ id: v }))],
    };
    return { family, etag: got.etag };
  }

  async function list(): Promise<PromptListing> {
    const folders = new Map<string, string[]>();
    const flat: string[] = [];
    for (const { key } of await blobs.list(PROMPTS)) {
      const rest = key.slice(PROMPTS.length);
      const slash = rest.indexOf("/");
      if (slash < 0) flat.push(rest);
      else if (!rest.slice(slash + 1).includes("/")) {
        const name = rest.slice(0, slash);
        folders.set(name, [...(folders.get(name) ?? []), rest.slice(slash + 1)]);
      } else if (!folders.has(rest.slice(0, slash))) folders.set(rest.slice(0, slash), []);
    }
    const families: PromptFamily[] = [];
    const invalid: InvalidFile[] = [];
    const names = [...new Set([...folders.keys(), ...flat.filter((f) => f.endsWith(".md")).map((f) => `\0${f}`)])].sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (name.startsWith("\0")) {
        invalid.push({ file: name.slice(1), errors: ["not in a family folder; run migrate-prompts"] });
        continue;
      }
      const r = await loadFamily(name, folders.get(name)!);
      if ("family" in r) families.push(r.family);
      else invalid.push(r.invalid);
    }
    return { families, invalid };
  }

  /** `adopted`: who made the current version current (the manifest's sidecar), when recorded. */
  async function getFamilyEntry(id: string): Promise<{ family: PromptFamily; etag: string; adopted?: Stamp } | undefined> {
    if (!promptIdSchema.safeParse(id).success) return undefined;
    const files = (await blobs.list(familyPrefix(id))).map((k) => k.key.slice(familyPrefix(id).length)).filter((f) => !f.includes("/"));
    const r = await loadFamily(id, files);
    if (!("family" in r)) return undefined;
    const adopted = await readStamp(blobs, keys.promptMeta(id));
    return { ...r, ...(adopted ? { adopted } : {}) };
  }

  async function getFamily(id: string): Promise<PromptFamily | undefined> {
    return (await getFamilyEntry(id))?.family;
  }

  /** A version with the ETag of its file (sent as `ETag`, expected back as `If-Match` on a save). */
  async function getVersionEntry(family: string, version: string): Promise<(PromptEntry & { etag: string; updated?: Stamp }) | undefined> {
    const f = await getFamily(family);
    if (!f?.versions.some((v) => v.id === version)) return undefined;
    const got = await blobs.get(keys.promptVersion(family, version));
    if (!got) return undefined;
    const updated = await readStamp(blobs, keys.promptVersion(family, version));
    return { family, id: version, content: got.body, etag: got.etag, ...(updated ? { updated } : {}) };
  }

  async function getVersion(family: string, version: string): Promise<PromptEntry | undefined> {
    const entry = await getVersionEntry(family, version);
    return entry && { family: entry.family, id: entry.id, content: entry.content };
  }

  const validContent = (content: unknown): FieldErrors =>
    typeof content === "string" && content.trim() ? {} : { content: fieldError("required", "must not be empty") };

  /** Rewrites `prompt.yaml` (every version listed, unlisted files included, in display order) if it still has `etag`. */
  async function writeManifest(f: PromptFamily, etag: string): Promise<{ ok: true; etag?: string } | { ok: false }> {
    const key = keys.promptMeta(f.id);
    if (!(await blobs.putIfMatch(key, manifestYaml(f), etag))) return { ok: false };
    return { ok: true, etag: (await blobs.get(key))?.etag };
  }

  return {
    list,
    getFamily,
    /** The family with the ETag of its `prompt.yaml` (sent as `ETag`, expected back as `If-Match` on manifest edits). */
    getFamilyEntry,
    getVersion,
    getVersionEntry,

    /** The family's current version. */
    async getCurrent(family: string): Promise<PromptEntry | undefined> {
      const f = await getFamily(family);
      return f && getVersion(family, f.current);
    },

    /** Creates `<id>/prompt.yaml` (title defaults to the id, category to `uncategorised`) and `<id>/v1.md`, which is current. */
    async createFamily(id: unknown, content: unknown, details: Partial<FamilyDetails>, by: string): Promise<SaveResult<PromptEntry>> {
      const errors = validContent(content);
      const parsed = promptIdSchema.safeParse(id);
      if (!parsed.success) errors.id = idError(parsed.error.issues, id);
      else if (parsed.data.length > MAX_ID_LENGTH) errors.id = tooLong(MAX_ID_LENGTH);
      const d = parsed.success ? checkDetails({ title: details.title?.trim() || parsed.data, description: details.description, category: details.category || "uncategorised" }) : undefined;
      if (d && !d.ok) Object.assign(errors, d.errors);
      if (Object.keys(errors).length || !d?.ok) return { ok: false, reason: "invalid", errors };
      const familyId = parsed.data!;
      if ((await blobs.list(familyPrefix(familyId))).length || (await blobs.get(`${PROMPTS}${familyId}.md`))) return { ok: false, reason: "exists" };
      if (!(await blobs.putIfAbsent(keys.promptVersion(familyId, "v1"), content as string))) return { ok: false, reason: "exists" };
      const manifest = manifestYaml({ title: d.value.title, description: d.value.description, category: d.value.category, current: "v1", versions: [] });
      if (!(await blobs.putIfAbsent(keys.promptMeta(familyId), manifest))) return { ok: false, reason: "exists" };
      await writeStamp(blobs, keys.promptVersion(familyId, "v1"), by);
      await writeStamp(blobs, keys.promptMeta(familyId), by); // v1 is current from the start
      return { ok: true, value: { family: familyId, id: "v1", content: content as string }, etag: (await blobs.get(keys.promptMeta(familyId)))?.etag };
    },

    /** Rewrites a version's file in place; with `ifMatch` only if the file still has that ETag. */
    async updateVersion(family: string, version: string, content: unknown, by: string, ifMatch?: string): Promise<SaveResult<PromptEntry>> {
      const current = await getVersionEntry(family, version);
      if (!current) return { ok: false, reason: "not-found" };
      const errors = validContent(content);
      if (Object.keys(errors).length) return { ok: false, reason: "invalid", errors };
      const key = keys.promptVersion(family, version);
      if (!(await blobs.putIfMatch(key, content as string, ifMatch ?? current.etag))) return { ok: false, reason: "conflict" };
      await writeStamp(blobs, key, by);
      return { ok: true, value: { family, id: version, content: content as string }, etag: (await blobs.get(key))?.etag };
    },

    /** Edits title, description and category. */
    async updateDetails(family: string, input: unknown, ifMatch?: string): Promise<SaveResult<PromptFamily>> {
      const cur = await getFamilyEntry(family);
      if (!cur) return { ok: false, reason: "not-found" };
      const raw = (input ?? {}) as Partial<FamilyDetails>;
      const d = checkDetails({ title: String(raw.title ?? ""), description: raw.description === undefined ? undefined : String(raw.description), category: String(raw.category ?? "") });
      if (!d.ok) return { ok: false, reason: "invalid", errors: d.errors };
      const next: PromptFamily = { ...cur.family, title: d.value.title, category: d.value.category };
      if (d.value.description) next.description = d.value.description;
      else delete next.description;
      const w = await writeManifest(next, ifMatch ?? cur.etag);
      return w.ok ? { ok: true, value: next, etag: w.etag } : { ok: false, reason: "conflict" };
    },

    /** Adopts a version: future model runs and judging use it. */
    async setCurrent(family: string, version: string, by: string, ifMatch?: string): Promise<SaveResult<PromptFamily>> {
      const cur = await getFamilyEntry(family);
      if (!cur?.family.versions.some((v) => v.id === version)) return { ok: false, reason: "not-found" };
      const next = { ...cur.family, current: version };
      const w = await writeManifest(next, ifMatch ?? cur.etag);
      if (!w.ok) return { ok: false, reason: "conflict" };
      await writeStamp(blobs, keys.promptMeta(family), by);
      return { ok: true, value: next, etag: w.etag };
    },

    /** The id "New version" suggests: `v` + one past the highest `vN` in the family (`v1` when there is none). */
    async nextVersionId(family: string): Promise<string | undefined> {
      const f = await getFamily(family);
      if (!f) return undefined;
      const max = Math.max(0, ...f.versions.map((v) => /^v(\d+)$/.exec(v.id)).map((m) => (m ? Number(m[1]) : 0)));
      return `v${max + 1}`;
    },

    /** Copies `from` (default: the current version) to a new version file and appends it to the manifest. */
    async createVersion(family: string, input: { id?: unknown; from?: unknown; notes?: unknown }, by: string, ifMatch?: string): Promise<SaveResult<PromptEntry>> {
      const cur = await getFamilyEntry(family);
      if (!cur) return { ok: false, reason: "not-found" };
      const f = cur.family;
      const errors: FieldErrors = {};
      const wanted = input.id === undefined || input.id === null || input.id === "" ? undefined : input.id;
      let id = "";
      if (wanted === undefined) id = (await this.nextVersionId(family))!;
      else {
        const parsed = promptIdSchema.safeParse(wanted);
        if (!parsed.success) errors.id = idError(parsed.error.issues, wanted);
        else if (parsed.data.length > MAX_ID_LENGTH) errors.id = tooLong(MAX_ID_LENGTH);
        else id = parsed.data;
      }
      const from = input.from === undefined || input.from === null || input.from === "" ? f.current : String(input.from);
      if (!f.versions.some((v) => v.id === from)) errors.from = fieldError("unknown_version", `version "${from}" does not exist`, { version: from, family });
      const notes = typeof input.notes === "string" ? input.notes.trim() : "";
      if (notes.length > MAX_NOTE_LENGTH) errors.notes = tooLong(MAX_NOTE_LENGTH);
      if (Object.keys(errors).length) return { ok: false, reason: "invalid", errors };
      if (f.versions.some((v) => v.id === id)) return { ok: false, reason: "exists" };
      // Before the file is written: from then on it is a version of the family, for everyone.
      if (ifMatch !== undefined && ifMatch !== cur.etag) return { ok: false, reason: "conflict" };
      const content = (await blobs.get(keys.promptVersion(family, from)))?.body ?? "";
      if (!(await blobs.putIfAbsent(keys.promptVersion(family, id), content))) return { ok: false, reason: "exists" };
      const w = await writeManifest({ ...f, versions: [...f.versions, { id, ...(notes ? { notes } : {}) }] }, ifMatch ?? cur.etag);
      // Someone saved the manifest in between. The file stays: their save may list it already, and a listed version
      // without a file makes the whole family invalid. Unlisted, it is a version like any other, only without notes.
      if (!w.ok) return { ok: false, reason: "conflict" };
      await writeStamp(blobs, keys.promptVersion(family, id), by);
      return { ok: true, value: { family, id, content }, etag: w.etag };
    },
  };
}

export interface FamilyDetails {
  title: string;
  description?: string;
  category: string;
}

function checkDetails(d: FamilyDetails): { ok: true; value: FamilyDetails } | { ok: false; errors: FieldErrors } {
  const r = promptManifestSchema.safeParse({ ...d, description: d.description ?? undefined, current: "v1" });
  if (!r.success) return { ok: false, errors: fieldErrorsFromZod(r.error.issues, { ...d, current: "v1" }) };
  if ((r.data.description?.length ?? 0) > MAX_NOTE_LENGTH) return { ok: false, errors: { description: tooLong(MAX_NOTE_LENGTH) } };
  return { ok: true, value: { title: r.data.title, ...(r.data.description ? { description: r.data.description } : {}), category: r.data.category } };
}

/** The manifest text of a family (also used by migrate-prompts). */
export function manifestYaml(f: Pick<PromptFamily, "title" | "description" | "category" | "current" | "versions">): string {
  return stringify({
    title: f.title,
    ...(f.description ? { description: f.description } : {}),
    category: f.category,
    current: f.current,
    ...(f.versions.length ? { versions: f.versions.map((v) => ({ id: v.id, ...(v.notes ? { notes: v.notes } : {}) })) } : {}),
  }, { blockQuote: "literal" }); // folding, the default, is very slow for some texts with many blank lines
}

export type PromptStore = ReturnType<typeof createPromptStore>;

/** The error for a value validated on its own (`promptIdSchema.safeParse(id)`): the root-path entry. */
function idError(issues: Parameters<typeof fieldErrorsFromZod>[0], input: unknown): FieldError {
  return fieldErrorsFromZod(issues, input)[""] ?? fieldError("invalid_value", "invalid id");
}

/** Stable key order, no defaults noise, literal blocks for multi-line text. */
function toYaml(s: Scenario): string {
  const doc = {
    id: s.id,
    title: s.title,
    category: s.category,
    systemPrompt: s.systemPrompt,
    user: {
      persona: s.user.persona,
      goal: s.user.goal,
      ...(s.user.opening.length ? { opening: s.user.opening } : {}),
      maxTurns: s.user.maxTurns,
    },
    rubric: s.rubric.map((c) => ({
      id: c.id,
      criterion: c.criterion,
      ...(c.critical ? { critical: true } : {}),
      ...(c.check ? { check: checkToYaml(c.check) } : {}),
      ...(c.stopOnFail ? { stopOnFail: true } : {}),
    })),
  };
  return stringify(doc, { lineWidth: 100, blockQuote: "literal" });
}

/** A check without its defaults: `ignoreCase` only when set. */
function checkToYaml(c: NonNullable<Scenario["rubric"][number]["check"]>) {
  if (c.type === "maxWords") return { type: c.type, max: c.max };
  return { type: c.type, ...(c.text !== undefined ? { text: c.text } : { pattern: c.pattern }), ...(c.ignoreCase ? { ignoreCase: true } : {}) };
}

export type ScenarioStore = ReturnType<typeof createScenarioStore>;
