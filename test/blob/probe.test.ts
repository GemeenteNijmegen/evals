import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FilesystemBlobStore } from "../../src/blob/filesystem.ts";
import { probeStore } from "../../src/blob/probe.ts";

describe("probeStore", () => {
  it("passes on a store with create-only writes", async () => {
    const s = new FilesystemBlobStore(join(await mkdtemp(join(tmpdir(), "blob-")), "root"));
    await probeStore(s);
    assert.deepEqual(await s.list("probe/"), []);
  });

  it("fails startup on a store whose putIfAbsent overwrites", async () => {
    const fake = new FilesystemBlobStore(join(await mkdtemp(join(tmpdir(), "blob-")), "root"));
    fake.putIfAbsent = async (key, body) => {
      await fake.put(key, body);
      return true;
    };
    await assert.rejects(() => probeStore(fake), /create-only/);
  });
});
