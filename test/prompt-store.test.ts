import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FilesystemBlobStore } from "../src/blob/filesystem.ts";
import { createPromptStore, createScenarioStore } from "../src/core/store.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "evals-prompts-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** Where the filesystem store keeps prompts. */
const prompts = () => path.join(dir, "content/prompts");
const blobs = () => new FilesystemBlobStore(dir);
const write = async (rel: string, content: string) => {
  await mkdir(path.dirname(path.join(prompts(), rel)), { recursive: true });
  await writeFile(path.join(prompts(), rel), content);
};
const manifest = (extra = "", current = "v1") => `title: Support\ncategory: customer-support\ncurrent: ${current}\n${extra}`;
/** The prompt store with a fixed acting user; who-changed-what is tested in content-attribution-api.test.ts. */
const BY = "test-user";
const store = () => {
  const s = createPromptStore(blobs());
  return {
    ...s,
    createFamily: (id: unknown, content: unknown, details: Parameters<typeof s.createFamily>[2] = {}) => s.createFamily(id, content, details, BY),
    updateVersion: (family: string, version: string, content: unknown, ifMatch?: string) => s.updateVersion(family, version, content, BY, ifMatch),
    setCurrent: (family: string, version: string, ifMatch?: string) => s.setCurrent(family, version, BY, ifMatch),
    createVersion: (family: string, input: Parameters<typeof s.createVersion>[1], ifMatch?: string) => s.createVersion(family, input, BY, ifMatch),
  };
};

describe("prompt store: families", () => {
  it("reads a family folder: metadata, current version and version texts", async () => {
    await write("support/prompt.yaml", `title: Acme support\ndescription: Copy of production.\ncategory: customer-support\ncurrent: v3\nversions:\n  - id: v1\n  - id: v3\n    notes: Firmer\n`);
    await write("support/v1.md", "One");
    await write("support/v3.md", "Three");
    const { families, invalid } = await store().list();
    assert.deepEqual(invalid, []);
    assert.deepEqual(families, [
      { id: "support", title: "Acme support", description: "Copy of production.", category: "customer-support", current: "v3", versions: [{ id: "v1" }, { id: "v3", notes: "Firmer" }] },
    ]);
    assert.deepEqual(await store().getVersion("support", "v3"), { family: "support", id: "v3", content: "Three" });
    assert.deepEqual(await store().getCurrent("support"), { family: "support", id: "v3", content: "Three" });
    assert.equal(await store().getVersion("support", "nope"), undefined);
    assert.equal(await store().getVersion("nope", "v1"), undefined);
    assert.equal(await store().getVersion("support", "../x"), undefined);
  });

  it("orders versions: listed ones first in manifest order, then unlisted ones alphabetically", async () => {
    await write("f/prompt.yaml", manifest("versions:\n  - id: zeta\n  - id: v1\n"));
    for (const v of ["v1", "zeta", "beta", "alpha"]) await write(`f/${v}.md`, v);
    const { families } = await store().list();
    assert.deepEqual(families[0]!.versions.map((v) => v.id), ["zeta", "v1", "alpha", "beta"]);
  });

  it("works without a versions list: all files are versions, alphabetical", async () => {
    await write("f/prompt.yaml", manifest());
    await write("f/v2.md", "2");
    await write("f/v1.md", "1");
    const { families } = await store().list();
    assert.deepEqual(families[0]!.versions.map((v) => v.id), ["v1", "v2"]);
  });

  it("ignores a missing prompts dir and non-markdown files in a family", async () => {
    assert.deepEqual(await store().list(), { families: [], invalid: [] });
    await write("f/prompt.yaml", manifest());
    await write("f/v1.md", "1");
    await write("f/notes.txt", "x");
    const { families, invalid } = await store().list();
    assert.equal(families[0]!.versions.length, 1);
    assert.deepEqual(invalid, []);
  });

  describe("invalid files are reported, never dropped", () => {
    const invalidOf = async () => (await store().list()).invalid;
    it("a flat prompts/*.md file", async () => {
      await write("old.md", "text");
      assert.deepEqual(await invalidOf(), [{ file: "old.md", errors: ["not in a family folder; run migrate-prompts"] }]);
    });
    it("a family folder without prompt.yaml", async () => {
      await write("f/v1.md", "1");
      assert.deepEqual(await invalidOf(), [{ file: "f/prompt.yaml", errors: ["missing: a family needs a prompt.yaml"] }]);
    });
    it("unparseable YAML", async () => {
      await write("f/prompt.yaml", "title: [oops\n");
      await write("f/v1.md", "1");
      const [inv] = await invalidOf();
      assert.equal(inv!.file, "f/prompt.yaml");
      assert.match(inv!.errors[0]!, /^YAML parse error/);
    });
    it("missing required fields", async () => {
      await write("f/prompt.yaml", "description: x\n");
      await write("f/v1.md", "1");
      const [inv] = await invalidOf();
      assert.deepEqual(inv!.errors.sort(), ["category: Invalid input: expected string, received undefined", "current: Invalid input: expected string, received undefined", "title: Invalid input: expected string, received undefined"]);
    });
    it("current naming a version that does not exist", async () => {
      await write("f/prompt.yaml", manifest("", "v9"));
      await write("f/v1.md", "1");
      assert.deepEqual(await invalidOf(), [{ file: "f/prompt.yaml", errors: ['current: version "v9" has no file v9.md'] }]);
    });
    it("a versions entry without a file", async () => {
      await write("f/prompt.yaml", manifest("versions:\n  - id: v1\n  - id: ghost\n"));
      await write("f/v1.md", "1");
      assert.deepEqual(await invalidOf(), [{ file: "f/prompt.yaml", errors: ['versions.1: version "ghost" has no file ghost.md'] }]);
    });
    it("a duplicate versions entry", async () => {
      await write("f/prompt.yaml", manifest("versions:\n  - id: v1\n  - id: v1\n"));
      await write("f/v1.md", "1");
      assert.deepEqual(await invalidOf(), [{ file: "f/prompt.yaml", errors: ['versions.1.id: duplicate version id "v1"'] }]);
    });
    it("a version file whose name is not a slug, and a folder whose name is not a slug", async () => {
      await write("f/prompt.yaml", manifest());
      await write("f/v1.md", "1");
      await write("f/Bad Name.md", "x");
      await write("Bad Family/prompt.yaml", manifest());
      await write("Bad Family/v1.md", "1");
      const invalid = await invalidOf();
      assert.deepEqual(invalid.map((i) => i.file).sort(), ["Bad Family", "f/Bad Name.md"]);
    });
    it("an invalid family is not offered as a family", async () => {
      await write("f/prompt.yaml", manifest("", "v9"));
      await write("f/v1.md", "1");
      assert.deepEqual((await store().list()).families, []);
      assert.equal(await store().getCurrent("f"), undefined);
    });
  });

  it("scenario validation rejects a family that does not exist, and flat files do not count", async () => {
    await write("old.md", "text");
    await write("support/prompt.yaml", manifest());
    await write("support/v1.md", "1");
    const scenarios = createScenarioStore(blobs());
    const scenario = (systemPrompt: string) => ({ id: "a", title: "A", category: "c", systemPrompt, user: { persona: "p", goal: "g", maxTurns: 1 }, rubric: [{ id: "r", criterion: "c" }] });
    assert.equal((await scenarios.validate(scenario("support"))).ok, true);
    const missing = await scenarios.validate(scenario("nope"));
    assert.deepEqual(missing, { ok: false, errors: { systemPrompt: { code: "unknown_prompt_family", params: { family: "nope" }, message: 'prompt family "nope" does not exist' } } });
    assert.equal((await scenarios.validate(scenario("old"))).ok, false);
  });
});

describe("prompt store: writing", () => {
  it("creates a family with v1 as current version, refusing an existing id", async () => {
    const r = await store().createFamily("sales-bot", "# Sales\n");
    assert.equal(r.ok, true);
    assert.equal(await readFile(path.join(prompts(), "sales-bot/v1.md"), "utf8"), "# Sales\n");
    assert.match(await readFile(path.join(prompts(), "sales-bot/prompt.yaml"), "utf8"), /title: sales-bot[\s\S]*category: uncategorised[\s\S]*current: v1/);
    assert.equal((await store().list()).families[0]!.current, "v1");
    assert.deepEqual(await store().createFamily("sales-bot", "x"), { ok: false, reason: "exists" });
    assert.equal((await store().createFamily("Bad Id", "x")).ok, false);
    assert.equal((await store().createFamily("ok-id", " ")).ok, false);
  });

  it("creates a family with title, description and category when given", async () => {
    const r = await store().createFamily("sales-bot", "Hi", { title: "Sales bot", description: "Sells.", category: "sales" });
    assert.equal(r.ok, true);
    const f = (await store().getFamily("sales-bot"))!;
    assert.deepEqual({ title: f.title, description: f.description, category: f.category }, { title: "Sales bot", description: "Sells.", category: "sales" });
    const bad = await store().createFamily("other", "Hi", { category: "Not A Slug" });
    assert.deepEqual(bad.ok === false && bad.reason === "invalid" && Object.keys(bad.errors), ["category"]);
  });

  it("updates a version in place and 404s an unknown family or version", async () => {
    await store().createFamily("sales-bot", "Old");
    assert.equal((await store().updateVersion("sales-bot", "v1", "New")).ok, true);
    assert.equal((await store().getCurrent("sales-bot"))!.content, "New");
    assert.deepEqual(await store().updateVersion("nope", "v1", "x"), { ok: false, reason: "not-found" });
    assert.deepEqual(await store().updateVersion("sales-bot", "v9", "x"), { ok: false, reason: "not-found" });
    assert.equal((await store().updateVersion("sales-bot", "v1", "")).ok, false);
  });

  it("edits details, keeping versions, notes and current", async () => {
    await write("f/prompt.yaml", manifest("versions:\n  - id: v1\n  - id: v2\n    notes: Shorter\n"));
    await write("f/v1.md", "1");
    await write("f/v2.md", "2");
    const r = await store().updateDetails("f", { title: "New title", description: "About", category: "sales" });
    assert.equal(r.ok, true);
    const f = (await store().getFamily("f"))!;
    assert.deepEqual(f, { id: "f", title: "New title", description: "About", category: "sales", current: "v1", versions: [{ id: "v1" }, { id: "v2", notes: "Shorter" }] });
    await store().updateDetails("f", { title: "T", description: "", category: "sales" });
    assert.equal((await store().getFamily("f"))!.description, undefined);
    assert.deepEqual(await store().updateDetails("nope", { title: "T", category: "sales" }), { ok: false, reason: "not-found" });
    const bad = await store().updateDetails("f", { title: " ", category: "No Good" });
    assert.deepEqual(bad.ok === false && bad.reason === "invalid" && Object.keys(bad.errors).sort(), ["category", "title"]);
  });

  it("makes a version current, refusing an unknown one", async () => {
    await write("f/prompt.yaml", manifest());
    await write("f/v1.md", "1");
    await write("f/v2.md", "2");
    assert.equal((await store().setCurrent("f", "v2")).ok, true);
    assert.equal((await store().getCurrent("f"))!.id, "v2");
    assert.deepEqual(await store().setCurrent("f", "v9"), { ok: false, reason: "not-found" });
    assert.deepEqual(await store().setCurrent("nope", "v1"), { ok: false, reason: "not-found" });
  });
});

describe("prompt store: new versions", () => {
  const seed = async () => {
    await write("f/prompt.yaml", manifest("versions:\n  - id: v1\n  - id: shorter\n    notes: Cut policy\n"));
    await write("f/v1.md", "One");
    await write("f/shorter.md", "Short");
    await write("f/zz.md", "Unlisted");
  };

  it("suggests the next free vN: one past the highest, skipping taken ids", async () => {
    await seed();
    assert.equal(await store().nextVersionId("f"), "v2");
    await write("f/v2.md", "2");
    await write("f/v7.md", "7");
    assert.equal(await store().nextVersionId("f"), "v8");
    await write("g/prompt.yaml", manifest("", "only"));
    await write("g/only.md", "x");
    assert.equal(await store().nextVersionId("g"), "v1");
    assert.equal(await store().nextVersionId("nope"), undefined);
  });

  it("copies the current version by default, with the next free id, and appends it to the manifest", async () => {
    await seed();
    const r = await store().createVersion("f", {});
    assert.deepEqual({ ...r, etag: undefined }, { ok: true, etag: undefined, value: { family: "f", id: "v2", content: "One" } });
    assert.equal(await readFile(path.join(prompts(), "f/v2.md"), "utf8"), "One");
    const f = (await store().getFamily("f"))!;
    assert.deepEqual(f.versions.map((v) => v.id), ["v1", "shorter", "zz", "v2"], "unlisted files keep their place; the new one goes last");
    assert.equal(f.current, "v1");
    assert.match(await readFile(path.join(prompts(), "f/prompt.yaml"), "utf8"), /id: v2/);
  });

  it("copies a chosen source, takes an id and notes", async () => {
    await seed();
    const r = await store().createVersion("f", { from: "shorter", id: "firmer", notes: "Firmer tone" });
    assert.deepEqual({ ...r, etag: undefined }, { ok: true, etag: undefined, value: { family: "f", id: "firmer", content: "Short" } });
    const f = (await store().getFamily("f"))!;
    assert.deepEqual(f.versions.at(-1), { id: "firmer", notes: "Firmer tone" });
    assert.deepEqual(f.versions[1], { id: "shorter", notes: "Cut policy" });
  });

  it("refuses a taken or invalid id and an unknown source or family", async () => {
    await seed();
    assert.deepEqual(await store().createVersion("f", { id: "v1" }), { ok: false, reason: "exists" });
    const bad = await store().createVersion("f", { id: "Bad Id" });
    assert.deepEqual(bad.ok === false && bad.reason === "invalid" && Object.keys(bad.errors), ["id"]);
    assert.equal(bad.ok === false && bad.reason === "invalid" && bad.errors.id?.code, "invalid_slug");
    assert.deepEqual(await store().createVersion("f", { from: "nope" }), {
      ok: false,
      reason: "invalid",
      errors: { from: { code: "unknown_version", params: { version: "nope", family: "f" }, message: 'version "nope" does not exist' } },
    });
    assert.deepEqual(await store().createVersion("nope", {}), { ok: false, reason: "not-found" });
  });

  it("writes nothing when the family was changed since it was loaded", async () => {
    await seed();
    const stale = (await store().getFamilyEntry("f"))!.etag;
    assert.ok((await store().setCurrent("f", "shorter", stale)).ok);
    assert.deepEqual(await store().createVersion("f", { id: "late" }, stale), { ok: false, reason: "conflict" });
    assert.ok(!(await store().getFamily("f"))!.versions.some((v) => v.id === "late"));
  });

  it("keeps the family valid when someone else saves it while the version is being written", async () => {
    await seed();
    const real = blobs();
    const racing = new Proxy(real, {
      get: (target, prop) => {
        if (prop === "putIfAbsent")
          return async (key: string, body: string) => {
            const r = await target.putIfAbsent(key, body);
            // The other save lists every version file it finds, so also the new one.
            if (key.endsWith("/late.md")) assert.ok((await store().setCurrent("f", "shorter")).ok);
            return r;
          };
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    assert.deepEqual(await createPromptStore(racing).createVersion("f", { id: "late" }, BY), { ok: false, reason: "conflict" });
    const { families, invalid } = await store().list();
    assert.deepEqual(invalid, []);
    const f = families.find((x) => x.id === "f")!;
    assert.equal(f.current, "shorter", "the other save is kept");
    assert.ok(f.versions.some((v) => v.id === "late"));
  });
});
