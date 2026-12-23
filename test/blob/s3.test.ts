import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, it } from "node:test";
import { probeStore } from "../../src/blob/probe.ts";
import { S3BlobStore } from "../../src/blob/s3.ts";
import { blobStoreContract } from "./contract.ts";
import { startFakeS3 } from "./fake-s3.ts";

const credentials = { accessKeyId: "test", secretAccessKey: "test-secret" };
const open = async (opts: Parameters<typeof startFakeS3>[0] = {}, prefix = "") => {
  const fake = await startFakeS3(opts);
  const store = new S3BlobStore({ bucket: "evals", prefix, endpoint: fake.endpoint, region: "us-east-1", credentials: async () => credentials });
  return { fake, store };
};

// Against the in-test fake S3 (paged listing, so continuation tokens are exercised).
const fakes: { close(): Promise<void> }[] = [];
after(() => Promise.all(fakes.map((f) => f.close())));
blobStoreContract("s3 (fake server)", async () => {
  const { fake, store } = await open({ pageSize: 2 }, "app/");
  fakes.push(fake);
  return store;
});

// Against a real S3-compatible server (MinIO in CI): set S3_TEST_ENDPOINT, S3_TEST_BUCKET and AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY.
const endpoint = process.env.S3_TEST_ENDPOINT;
const bucket = process.env.S3_TEST_BUCKET;
if (endpoint && bucket) {
  blobStoreContract("s3 (MinIO)", async () => {
    const store = new S3BlobStore({ bucket, prefix: `test-${randomBytes(6).toString("hex")}/`, endpoint, region: process.env.STORE_REGION ?? "us-east-1" });
    return store;
  });
} else {
  describe("BlobStore contract: s3 (MinIO)", () => {
    it("skipped: set S3_TEST_ENDPOINT and S3_TEST_BUCKET to run against MinIO", { skip: true }, () => {});
  });
}

describe("S3BlobStore", () => {
  it("sends If-None-Match: * for putIfAbsent and a quoted If-Match for putIfMatch", async () => {
    const { fake, store } = await open();
    fakes.push(fake);
    await store.putIfAbsent("runs/a/run.json", "1");
    const { etag } = (await store.get("runs/a/run.json"))!;
    await store.putIfMatch("runs/a/run.json", "2", etag);
    const puts = fake.requests.filter((r) => r.method === "PUT");
    assert.equal(puts[0]!.headers["if-none-match"], "*");
    assert.equal(puts[1]!.headers["if-match"], `"${etag}"`);
    assert.ok(!etag.includes('"'), "ETags are exposed without quotes");
  });

  it("stores keys under the configured prefix and lists them without it", async () => {
    const { fake, store } = await open({}, "team/app/");
    fakes.push(fake);
    await store.put("sessions/a.json", "x");
    assert.ok(fake.requests.some((r) => r.method === "PUT" && r.path === "/evals/team/app/sessions/a.json"));
    assert.deepEqual((await store.list("sessions/")).map((e) => e.key), ["sessions/a.json"]);
  });

  it("signs every request", async () => {
    const { fake, store } = await open();
    fakes.push(fake);
    await store.put("sessions/a.json", "x");
    await store.get("sessions/a.json");
    await store.list("");
    await store.delete("sessions/a.json");
    for (const r of fake.requests) assert.match(String(r.headers.authorization), /^AWS4-HMAC-SHA256 Credential=test\/\d{8}\/us-east-1\/s3\/aws4_request, /);
  });

  it("throws on an unexpected status instead of reporting a lost race", async () => {
    const { fake, store } = await open();
    fakes.push(fake);
    const bad = new S3BlobStore({ bucket: "evals", endpoint: fake.endpoint, region: "us-east-1", credentials: async () => ({ accessKeyId: "x", secretAccessKey: "y" }), fetch: async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) });
    await assert.rejects(() => bad.putIfAbsent("sessions/a.json", "x"), /403.*AccessDenied/s);
    await assert.rejects(() => bad.get("sessions/a.json"), /403/);
    void store;
  });

  it("putIfAbsent treats only 412 and 409 as refused: a 404 (no such bucket) throws, while putIfMatch on a missing key is false", async () => {
    const noBucket = (status: number) => new S3BlobStore({ bucket: "evals", endpoint: "http://127.0.0.1:1", region: "us-east-1", credentials: async () => credentials, fetch: async () => new Response("<Error><Code>NoSuchBucket</Code></Error>", { status }) });
    await assert.rejects(() => noBucket(404).putIfAbsent("sessions/a.json", "x"), /404.*NoSuchBucket/s);
    assert.equal(await noBucket(412).putIfAbsent("sessions/a.json", "x"), false);
    assert.equal(await noBucket(409).putIfAbsent("sessions/a.json", "x"), false);
    await assert.rejects(() => noBucket(404).putIfMatch("sessions/a.json", "x", "etag"), /NoSuchBucket/);
    const noKey = new S3BlobStore({ bucket: "evals", endpoint: "http://127.0.0.1:1", region: "us-east-1", credentials: async () => credentials, fetch: async () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 }) });
    assert.equal(await noKey.putIfMatch("sessions/a.json", "x", "etag"), false);
  });

  it("the startup probe accepts a store with conditional writes", async () => {
    const { fake, store } = await open();
    fakes.push(fake);
    await probeStore(store);
    assert.deepEqual(await store.list("probe/"), []);
  });

  it("the startup probe rejects a store that ignores conditional writes", async () => {
    const { fake, store } = await open({ ignoreConditionals: true });
    fakes.push(fake);
    await assert.rejects(() => probeStore(store), /create-only/);
  });
});
