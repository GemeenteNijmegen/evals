import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

describe("GET /api/models", () => {
  it("lists the gateway's models sorted and deduplicated, with the .env defaults", async () => {
    t = await startTestApp();
    t.gateway.models = ["zeta", "alpha", "zeta", "judge-model"];
    const res = await t.api("GET", "/api/models");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { models: ["alpha", "judge-model", "zeta"], defaults: { simulator: "sim-model", judge: "judge-model" } });
  });

  it("calls /v1/models without doubling a base URL that already ends in /v1", async () => {
    t = await startTestApp();
    t.gateway.models = ["a"];
    const t2 = await startTestApp({ config: { gateway: { baseUrl: `${t.gateway.baseUrl}/v1/` } } });
    try {
      assert.deepEqual((await t2.api("GET", "/api/models")).body.models, ["a"]);
    } finally {
      await t2.close();
    }
  });

  it("reports null defaults when SIMULATOR_MODEL and JUDGE_MODEL are unset", async () => {
    t = await startTestApp({ config: { simulator: { model: undefined, params: {} }, judge: { model: undefined, params: {} } } });
    t.gateway.models = ["a"];
    const res = await t.api("GET", "/api/models");
    assert.deepEqual(res.body.defaults, { simulator: null, judge: null });
  });

  it("answers 502 with the defaults when the gateway fails", async () => {
    t = await startTestApp();
    t.gateway.modelsStatus = 500;
    const res = await t.api("GET", "/api/models");
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, "gateway_error");
    assert.match(res.body.error.params.detail, /500/);
    assert.equal(res.body.message, res.body.error.params.detail);
    assert.deepEqual(res.body.defaults, { simulator: "sim-model", judge: "judge-model" });
  });

  it("answers 503 naming GATEWAY_BASE_URL when the gateway is not configured", async () => {
    t = await startTestApp({ config: { gateway: {} } });
    const res = await t.api("GET", "/api/models");
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "config_error");
    assert.match(res.body.error.params.detail, /GATEWAY_BASE_URL/);
    assert.ok(res.body.message);
  });
});
