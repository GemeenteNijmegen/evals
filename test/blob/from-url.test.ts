import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FilesystemBlobStore } from "../../src/blob/filesystem.ts";
import { storeFromUrl } from "../../src/blob/from-url.ts";
import { S3BlobStore } from "../../src/blob/s3.ts";
import { startFakeS3 } from "./fake-s3.ts";

describe("storeFromUrl", () => {
  it("file:// gives a filesystem store rooted at the path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "blob-"));
    const store = storeFromUrl(`file://${dir}/root`, {});
    assert.ok(store instanceof FilesystemBlobStore);
    await store.put("sessions/a.json", "x");
    assert.equal(await readFile(join(dir, "root", "sessions/a.json"), "utf8"), "x");
  });

  it("s3://bucket/prefix gives an S3 store using STORE_ENDPOINT, STORE_REGION and environment credentials", async () => {
    const fake = await startFakeS3();
    try {
      const store = storeFromUrl("s3://evals/team/app", {
        STORE_ENDPOINT: fake.endpoint,
        STORE_REGION: "eu-west-1",
        AWS_ACCESS_KEY_ID: "k",
        AWS_SECRET_ACCESS_KEY: "s",
      });
      assert.ok(store instanceof S3BlobStore);
      await store.put("sessions/a.json", "x");
      const put = fake.requests.find((r) => r.method === "PUT")!;
      assert.equal(put.path, "/evals/team/app/sessions/a.json");
      assert.match(String(put.headers.authorization), /Credential=k\/\d{8}\/eu-west-1\/s3\//);
    } finally {
      await fake.close();
    }
  });

  it("rejects unknown schemes and a missing bucket", () => {
    assert.throws(() => storeFromUrl("ftp://x/y", {}), /STORE/);
    assert.throws(() => storeFromUrl("s3:///prefix", {}), /bucket/);
    assert.throws(() => storeFromUrl("", {}), /STORE/);
  });
});
