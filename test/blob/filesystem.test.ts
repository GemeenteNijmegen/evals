import assert from "node:assert/strict";
import { mkdtemp, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FilesystemBlobStore } from "../../src/blob/filesystem.ts";
import { blobStoreContract } from "./contract.ts";

const fresh = async () => new FilesystemBlobStore(join(await mkdtemp(join(tmpdir(), "blob-")), "root"));

blobStoreContract("filesystem", fresh);

describe("FilesystemBlobStore", () => {
  it("keeps every path under the root, even for keys that bypass the helpers", async () => {
    const s = await fresh();
    for (const key of ["../escape.json", "a/../../escape.json", "/etc/passwd", "a\\..\\b"]) {
      await assert.rejects(() => s.put(key, "x"), key);
      await assert.rejects(() => s.get(key), key);
      await assert.rejects(() => s.putIfAbsent(key, "x"), key);
      await assert.rejects(() => s.delete(key), key);
    }
    await assert.rejects(() => s.list("../"));
  });

  it("creates the root 0700 and files 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blob-"));
    const root = join(dir, "root");
    const s = new FilesystemBlobStore(root);
    await s.putIfAbsent("sessions/a.json", "1");
    await s.put("sessions/b.json", "2");
    const b = (await s.get("sessions/b.json"))!;
    await s.putIfMatch("sessions/b.json", "3", b.etag);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(join(root, "sessions"))).mode & 0o777, 0o700);
    for (const f of ["a", "b"]) assert.equal((await stat(join(root, "sessions", `${f}.json`))).mode & 0o777, 0o600);
  });

  it("refuses a path that leaves the root through a symlink", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blob-"));
    const s = new FilesystemBlobStore(join(dir, "root"));
    await s.put("sessions/a.json", "1");
    await symlink(dir, join(dir, "root", "link"));
    await assert.rejects(() => s.get("link/outside.json"));
    await assert.rejects(() => s.put("link/outside.json", "x"));
  });
});
