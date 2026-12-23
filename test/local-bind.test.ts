import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { ConfigError, loadConfig } from "../src/core/config.ts";
import { startTestApp } from "./harness/app.ts";

const base = {};

describe("HOST and ALLOW_UNAUTHENTICATED", () => {
  it("defaults to 127.0.0.1 without the override", () => {
    const config = loadConfig(base);
    assert.equal(config.host, "127.0.0.1");
    assert.equal(config.allowUnauthenticated, false);
  });

  it("accepts loopback hosts", () => {
    for (const host of ["127.0.0.1", "::1", "localhost"]) assert.equal(loadConfig({ ...base, HOST: host }).host, host);
  });

  it("refuses a non-loopback HOST, naming both variables", () => {
    assert.throws(
      () => loadConfig({ ...base, HOST: "0.0.0.0" }),
      (e) => e instanceof ConfigError && /HOST=0\.0\.0\.0/.test(e.message) && /ALLOW_UNAUTHENTICATED=true/.test(e.message),
    );
  });

  it("accepts a non-loopback HOST with ALLOW_UNAUTHENTICATED=true", () => {
    const config = loadConfig({ ...base, HOST: "0.0.0.0", ALLOW_UNAUTHENTICATED: "true" });
    assert.equal(config.host, "0.0.0.0");
    assert.equal(config.allowUnauthenticated, true);
  });

  it("only the exact value true counts as the override", () => {
    assert.throws(() => loadConfig({ ...base, HOST: "0.0.0.0", ALLOW_UNAUTHENTICATED: "yes" }), ConfigError);
  });
});

/** GET with an explicit Host header (fetch forbids setting it). */
function getWithHost(baseUrl: string, path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(baseUrl + path, { headers: { host } }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
  });
}

describe("Host-header guard (DNS rebinding)", () => {
  it("rejects a foreign Host with 403 host_not_allowed, for the API and static files", async () => {
    const t = await startTestApp();
    try {
      for (const p of ["/api/scenarios", "/", "/styles.css"]) {
        const res = await getWithHost(t.baseUrl, p, "evil.example");
        assert.equal(res.status, 403, p);
        assert.equal(JSON.parse(res.body).error.code, "host_not_allowed");
      }
      assert.equal((await getWithHost(t.baseUrl, "/api/scenarios", "localhost.evil.example:3000")).status, 403);
    } finally {
      await t.close();
    }
  });

  it("accepts localhost, 127.0.0.1 and [::1], with or without a port", async () => {
    const t = await startTestApp();
    try {
      for (const host of ["localhost:3000", "127.0.0.1:3000", "127.0.0.1", "[::1]:3000", "LOCALHOST"]) {
        assert.equal((await getWithHost(t.baseUrl, "/api/scenarios", host)).status, 200, host);
      }
    } finally {
      await t.close();
    }
  });

  it("is off in auth mode: requests are authenticated, whatever the Host", async () => {
    const t = await startTestApp({ oidc: {} });
    try {
      assert.notEqual((await getWithHost(t.baseUrl, "/api/me", "evil.example")).status, 403);
    } finally {
      await t.close();
    }
  });

  it("is off with ALLOW_UNAUTHENTICATED", async () => {
    const t = await startTestApp({ config: { allowUnauthenticated: true } });
    try {
      assert.equal((await getWithHost(t.baseUrl, "/api/scenarios", "evil.example")).status, 200);
    } finally {
      await t.close();
    }
  });
});
