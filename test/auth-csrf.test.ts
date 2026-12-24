import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { startTestApp, type TestApp } from "./harness/app.ts";
import { Browser } from "./harness/browser.ts";

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

/** A signed-in browser plus the CSRF token `/api/me` hands out. */
async function session() {
  t = await startTestApp({ oidc: {} });
  t.idp!.user = { sub: "u-1", claims: { name: "Ann Smith", email: "ann@example.org", roles: ["evals-user"] } };
  const b = await t.signIn();
  const me = await b.get(`${t.baseUrl}/api/me`);
  return { b, token: me.json.csrfToken as string };
}

const post = (b: Browser, headers: Record<string, string>, body: unknown = {}) =>
  b.request(`${t.baseUrl}/api/runs/nope/cancel`, { method: "POST", headers, body });

describe("CSRF protection (auth mode)", () => {
  it("accepts a write with same-origin Origin, the token and a JSON body", async () => {
    const { b, token } = await session();
    const r = await post(b, { origin: t.baseUrl, "x-csrf-token": token, "sec-fetch-site": "same-origin" });
    assert.equal(r.status, 404, "passed the CSRF checks and reached the route");
  });

  it("rejects a missing Origin", async () => {
    const { b, token } = await session();
    const r = await post(b, { "x-csrf-token": token });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "csrf_failed");
  });

  it("rejects a foreign Origin", async () => {
    const { b, token } = await session();
    const r = await post(b, { origin: "https://evil.example", "x-csrf-token": token });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "csrf_failed");
  });

  it("rejects a cross-site Sec-Fetch-Site", async () => {
    const { b, token } = await session();
    for (const site of ["cross-site", "same-site", "none"]) {
      const r = await post(b, { origin: t.baseUrl, "x-csrf-token": token, "sec-fetch-site": site });
      assert.equal(r.status, 403, site);
      assert.equal(r.json.error.code, "csrf_failed");
    }
  });

  it("rejects a missing token and a wrong token", async () => {
    const { b, token } = await session();
    for (const headers of [<Record<string, string>>{ origin: t.baseUrl }, { origin: t.baseUrl, "x-csrf-token": "wrong" }, { origin: t.baseUrl, "x-csrf-token": token.slice(0, -1) }]) {
      const r = await post(b, headers);
      assert.equal(r.status, 403);
      assert.equal(r.json.error.code, "csrf_failed");
    }
  });

  it("rejects a non-JSON body", async () => {
    const { b, token } = await session();
    const r = await post(b, { origin: t.baseUrl, "x-csrf-token": token, "content-type": "text/plain" });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "csrf_failed");
  });

  it("checks logout when there is a session: foreign Origin, missing token and non-JSON are rejected and the session survives", async () => {
    const { b, token } = await session();
    const logout = (headers: Record<string, string>) => b.request(`${t.baseUrl}/auth/logout`, { method: "POST", headers, body: {} });
    for (const headers of <Record<string, string>[]>[{ origin: "https://evil.example", "x-csrf-token": token }, { origin: t.baseUrl }, { "x-csrf-token": token }, { origin: t.baseUrl, "x-csrf-token": token, "sec-fetch-site": "cross-site" }, { origin: t.baseUrl, "x-csrf-token": token, "content-type": "text/plain" }]) {
      const r = await logout(headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.equal(r.json.error.code, "csrf_failed");
    }
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 200, "still signed in");
    assert.equal((await logout({ origin: t.baseUrl, "x-csrf-token": token })).status, 200);
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 401);
  });

  it("checks only where the request comes from for a logout without a session", async () => {
    t = await startTestApp({ oidc: {} });
    const logout = (headers: Record<string, string>) => new Browser().request(`${t.baseUrl}/auth/logout`, { method: "POST", headers });
    for (const headers of <Record<string, string>[]>[{}, { origin: "https://evil.example" }, { origin: t.baseUrl, "sec-fetch-site": "cross-site" }]) {
      const r = await logout(headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
      assert.deepEqual(r.headers.getSetCookie(), [], "the browser keeps its cookies");
    }
    assert.equal((await logout({ origin: t.baseUrl })).status, 200);
  });

  it("does not check GET requests", async () => {
    const { b } = await session();
    const r = await b.get(`${t.baseUrl}/api/scenarios`);
    assert.equal(r.status, 200);
  });
});
