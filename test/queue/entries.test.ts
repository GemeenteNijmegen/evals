import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startFakeS3, type FakeS3 } from "../blob/fake-s3.ts";

let fake: FakeS3 | undefined;
const saved = { ...process.env };
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

async function useStore(ignoreConditionals: boolean) {
  fake = await startFakeS3({ ignoreConditionals });
  Object.assign(process.env, {
    STORE: "s3://evals/app/",
    STORE_ENDPOINT: fake.endpoint,
    STORE_REGION: "us-east-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test-secret",
    GATEWAY_BASE_URL: "http://127.0.0.1:1",
    GATEWAY_API_KEY: "k",
  });
}

// Each Lambda entry checks at cold start, like the web entry, that the store supports create-only writes.
for (const [name, path] of [
  ["worker", "../../src/queue/worker.ts"],
  ["dead-letter handler", "../../src/queue/dead-letter.ts"],
] as const) {
  describe(`${name} entry`, () => {
    it("refuses a store that ignores conditional writes", async () => {
      await useStore(true);
      const { handler } = await import(`${path}?bad`);
      await assert.rejects(() => handler({ Records: [] }), /create-only/);
      await assert.rejects(() => handler({ Records: [] }), /create-only/, "and keeps refusing on the next invocation");
    });

    it("probes once, then handles events", async () => {
      await useStore(false);
      const { handler } = await import(`${path}?good`);
      const probes = () => fake!.requests.filter((r) => r.method === "PUT" && r.path.includes("/probe/")).length;
      await handler({ Records: [] });
      assert.ok(probes() > 0, "probed at cold start");
      const after = probes();
      await handler({ Records: [] });
      assert.equal(probes(), after, "not again on a warm invocation");
    });
  });
}
