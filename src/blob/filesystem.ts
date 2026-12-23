import { createHash, randomBytes } from "node:crypto";
import { chmod, link, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { BlobStore } from "./store.ts";

const TMP_DIR = ".tmp";

const etagOf = (body: string) => createHash("sha256").update(body).digest("hex");
const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

/** Local-folder backend. Root is created 0700, files 0600; every path is checked to stay under the root. */
export class FilesystemBlobStore implements BlobStore {
  private readonly root: string;
  private realRoot: string | undefined;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(root: string) {
    this.root = resolve(root);
  }

  private async ensureRoot(): Promise<string> {
    if (!this.realRoot) {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await chmod(this.root, 0o700);
      this.realRoot = await realpath(this.root);
    }
    return this.realRoot;
  }

  /** Resolves a key to an absolute path and asserts it stays under the root (symlinks included). */
  private async pathFor(key: string): Promise<string> {
    const root = await this.ensureRoot();
    if (key.includes("\\") || key.includes("\0")) throw new Error(`Invalid key: ${JSON.stringify(key)}`);
    const path = resolve(root, key);
    if (!path.startsWith(root + sep)) throw new Error(`Key escapes the store root: ${JSON.stringify(key)}`);
    // Follow symlinks on the deepest existing ancestor.
    let existing = path;
    for (;;) {
      try {
        const real = await realpath(existing);
        if (real !== root && !real.startsWith(root + sep)) throw new Error(`Key escapes the store root: ${JSON.stringify(key)}`);
        break;
      } catch (e) {
        if (!isMissing(e)) throw e;
        const parent = dirname(existing);
        if (parent === existing) break;
        existing = parent;
      }
    }
    return path;
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  private async writeTemp(body: string): Promise<string> {
    const root = await this.ensureRoot();
    const dir = resolve(root, TMP_DIR);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = resolve(dir, randomBytes(8).toString("hex"));
    await writeFile(tmp, body, { mode: 0o600, flag: "wx" });
    return tmp;
  }

  async get(key: string) {
    const path = await this.pathFor(key);
    try {
      const body = await readFile(path, "utf8");
      return { body, etag: etagOf(body) };
    } catch (e) {
      if (isMissing(e) || (e as NodeJS.ErrnoException)?.code === "EISDIR") return undefined;
      throw e;
    }
  }

  async putIfAbsent(key: string, body: string) {
    const path = await this.pathFor(key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = await this.writeTemp(body);
    try {
      // link() fails with EEXIST if the target exists: atomic create-only, and readers never see a partial file.
      await link(tmp, path);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return false;
      throw e;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  putIfMatch(key: string, body: string, etag: string) {
    return this.withLock(key, async () => {
      const current = await this.get(key);
      if (!current || current.etag !== etag) return false;
      await this.replace(key, body);
      return true;
    });
  }

  put(key: string, body: string) {
    return this.withLock(key, () => this.replace(key, body));
  }

  private async replace(key: string, body: string): Promise<void> {
    const path = await this.pathFor(key);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = await this.writeTemp(body);
    try {
      await rename(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  async delete(key: string) {
    const path = await this.pathFor(key);
    await rm(path, { force: true });
  }

  async list(prefix: string) {
    const root = await this.ensureRoot();
    if (prefix !== "") await this.pathFor(prefix.replace(/\/$/, "") + "/x");
    const out: { key: string; etag: string }[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        if (isMissing(e)) return;
        throw e;
      }
      for (const entry of entries) {
        if (rel === "" && entry.name === TMP_DIR) continue;
        const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) {
          // Only descend where the prefix can still match.
          if ((childRel + "/").startsWith(prefix) || prefix.startsWith(childRel + "/")) await walk(resolve(dir, entry.name), childRel);
        } else if (entry.isFile() && childRel.startsWith(prefix)) {
          const body = await readFile(resolve(dir, entry.name), "utf8");
          out.push({ key: childRel, etag: etagOf(body) });
        }
      }
    };
    await walk(root, "");
    return out;
  }
}
