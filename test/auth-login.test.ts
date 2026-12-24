import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import net from "node:net";
import { afterEach, describe, it } from "node:test";
import { discoverOidc } from "../src/server/oidc.ts";
import { Browser } from "./harness/browser.ts";
import { startTestApp, type TestApp } from "./harness/app.ts";

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const keysUnder = async (prefix: string) => (await t.store.list(prefix)).map((e) => e.key);

/** The login flow one hop at a time: /auth/login, the IdP's /authorize, then the app's /auth/callback. */
async function login(b: Browser, returnTo?: string, tamperCallback?: (url: URL) => void) {
  const q = returnTo === undefined ? "" : `?returnTo=${encodeURIComponent(returnTo)}`;
  const start = await b.get(`${t.baseUrl}/auth/login${q}`, { follow: false });
  const approved = await b.get(start.location!, { follow: false });
  const callback = new URL(approved.location!);
  tamperCallback?.(callback);
  const done = await b.get(callback.toString(), { follow: false });
  return { start, approved, done };
}

describe("OIDC login", () => {
  it("sends the browser to the IdP with PKCE, state and nonce, and keeps the login state in an HttpOnly cookie, not the store", async () => {
    t = await startTestApp({ oidc: {} });
    const b = new Browser();
    const r = await b.get(`${t.baseUrl}/auth/login?returnTo=%2F`, { follow: false });
    assert.equal(r.status, 302);
    const to = new URL(r.location!);
    assert.equal(to.origin + to.pathname, `${t.idp!.issuer}/authorize`);
    assert.equal(to.searchParams.get("response_type"), "code");
    assert.equal(to.searchParams.get("client_id"), "evals-test");
    assert.equal(to.searchParams.get("redirect_uri"), `${t.baseUrl}/auth/callback`);
    assert.equal(to.searchParams.get("code_challenge_method"), "S256");
    assert.match(to.searchParams.get("scope")!, /\bopenid\b/);
    for (const p of ["code_challenge", "state", "nonce"]) assert.ok(to.searchParams.get(p), p);
    const cookie = b.setCookies.find((c) => c.startsWith("__Host-login="))!;
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; Secure/);
    assert.match(cookie, /; SameSite=Lax/);
    assert.match(cookie, /; Path=\//);
    assert.ok(!cookie.includes(to.searchParams.get("state")!), "state is encrypted in the cookie");
    assert.ok(!cookie.includes(to.searchParams.get("nonce")!), "nonce is encrypted in the cookie");
  });

  it("repeated /auth/login without a callback writes nothing to the store", async () => {
    t = await startTestApp({ oidc: {} });
    const b = new Browser();
    for (let i = 0; i < 3; i++) await b.get(`${t.baseUrl}/auth/login`, { follow: false });
    assert.deepEqual(await keysUnder(""), []);
  });

  it("login, callback, session, /api/me: user and CSRF token returned, session stored under the token's hash", async () => {
    t = await startTestApp({ oidc: {} });
    t.idp!.user = { sub: "u-1", claims: { name: "Ann Smith", email: "ann@example.org", roles: ["evals-user"] } };
    const b = new Browser();
    const { done } = await login(b, "/");
    assert.equal(done.status, 302);
    assert.equal(done.location, `${t.baseUrl}/`);

    const sessionCookie = b.setCookies.find((c) => c.startsWith("__Host-session="))!;
    const [first, ...attrs] = sessionCookie.split("; ");
    const token = first!.slice("__Host-session=".length);
    assert.ok(token.length >= 43, "256 random bits, base64url");
    assert.deepEqual(attrs.filter((a) => !/^(Max-Age|Expires)=/i.test(a)).sort(), ["HttpOnly", "Path=/", "SameSite=Lax", "Secure"]);
    assert.ok(attrs.some((a) => a === `Max-Age=${8 * 3600}`), "absolute lifetime of SESSION_TTL_HOURS");
    assert.equal(b.cookie(t.baseUrl, "__Host-login"), undefined, "login-state cookie is cleared");

    const sessions = await keysUnder("sessions/");
    assert.deepEqual(sessions, [`sessions/${sha256(token)}.json`]);
    const session = JSON.parse((await t.store.get(sessions[0]!))!.body);
    const userKey = `users/${sha256(`${t.idp!.issuer}|u-1`)}.json`;
    assert.deepEqual(await keysUnder("users/"), [userKey]);
    assert.equal(session.userId, sha256(`${t.idp!.issuer}|u-1`));
    assert.ok(session.csrfToken && session.createdAt && session.expiresAt);
    assert.ok(Date.parse(session.expiresAt) - Date.parse(session.createdAt) === 8 * 3600_000);
    const stored = JSON.stringify(session) + (await t.store.get(userKey))!.body;
    assert.ok(!/token|id_token|access/i.test(stored.replace(/csrfToken/g, "")), "no IdP tokens are stored");

    const me = await b.get(`${t.baseUrl}/api/me`);
    assert.equal(me.status, 200);
    assert.deepEqual(me.json, { id: session.userId, name: "Ann Smith", username: null, email: "ann@example.org", roles: [], csrfToken: session.csrfToken });
  });

  it("falls back to preferred_username for the name and null for a missing email", async () => {
    t = await startTestApp({ oidc: {} });
    t.idp!.user = { sub: "u-2", claims: { preferred_username: "ann@corp", roles: ["evals-user"] } };
    const b = await t.signIn();
    const me = (await b.get(`${t.baseUrl}/api/me`)).json;
    assert.equal(me.name, "ann@corp");
    assert.equal(me.email, null);
  });

  it("stores preferred_username as the username, refreshed on the next login; null when the claim is missing", async () => {
    t = await startTestApp({ oidc: {} });
    t.idp!.user = { sub: "u-3", claims: { name: "Ann Smith", preferred_username: "ann", roles: ["evals-user"] } };
    const first = (await (await t.signIn()).get(`${t.baseUrl}/api/me`)).json;
    assert.equal(first.username, "ann");
    assert.equal(first.name, "Ann Smith");
    t.idp!.user = { sub: "u-3", claims: { name: "Ann Smith", preferred_username: "asmith", roles: ["evals-user"] } };
    const second = (await (await t.signIn()).get(`${t.baseUrl}/api/me`)).json;
    assert.equal(second.id, first.id);
    assert.equal(second.username, "asmith");
    const stored = JSON.parse((await t.store.get(`users/${first.id}.json`))!.body);
    assert.equal(stored.username, "asmith");
    t.idp!.user = { sub: "u-3", claims: { name: "Ann Smith", roles: ["evals-user"] } };
    const third = (await (await t.signIn()).get(`${t.baseUrl}/api/me`)).json;
    assert.equal(third.username, null);
  });

  it("a second login refreshes the name and keeps the user id", async () => {
    t = await startTestApp({ oidc: {} });
    t.idp!.user = { sub: "u-1", claims: { name: "Ann", roles: ["evals-user"] } };
    const first = (await (await t.signIn()).get(`${t.baseUrl}/api/me`)).json;
    t.idp!.user = { sub: "u-1", claims: { name: "Ann Smith", roles: ["evals-user"] } };
    const second = (await (await t.signIn()).get(`${t.baseUrl}/api/me`)).json;
    assert.equal(second.id, first.id);
    assert.equal(second.name, "Ann Smith");
    assert.equal((await keysUnder("users/")).length, 1);
  });

  it("rejects a state that does not match the login, with no session", async () => {
    t = await startTestApp({ oidc: {} });
    const b = new Browser();
    const { done } = await login(b, "/", (u) => u.searchParams.set("state", "forged"));
    assert.equal(done.status, 400);
    assert.equal(b.cookie(t.baseUrl, "__Host-session"), undefined);
    assert.deepEqual(await keysUnder("sessions/"), []);
    assert.deepEqual(await keysUnder("users/"), []);
  });

  it("rejects an ID token whose nonce does not match", async () => {
    t = await startTestApp({ oidc: {} });
    t.idp!.tamper = { nonce: "wrong" };
    const b = new Browser();
    const { done } = await login(b);
    assert.equal(done.status, 400);
    assert.equal(b.cookie(t.baseUrl, "__Host-session"), undefined);
    assert.deepEqual(await keysUnder("sessions/"), []);
  });

  it("rejects a callback without a login cookie", async () => {
    t = await startTestApp({ oidc: {} });
    const other = new Browser();
    const start = await other.get(`${t.baseUrl}/auth/login`, { follow: false });
    const callback = (await other.get(start.location!, { follow: false })).location!;
    const r = await new Browser().get(callback, { follow: false });
    assert.equal(r.status, 400);
    assert.deepEqual(await keysUnder("sessions/"), []);
  });

  it("a login-state cookie can only be used once", async () => {
    t = await startTestApp({ oidc: {} });
    const b = new Browser();
    const { approved, done } = await login(b);
    assert.equal(done.status, 302);
    const replay = await new Browser().get(approved.location!, { follow: false });
    assert.equal(replay.status, 400);
  });
});

describe("required role", () => {
  it("is found at the Entra-style path (roles)", async () => {
    t = await startTestApp({ oidc: {} });
    t.idp!.user = { sub: "e1", claims: { name: "E", roles: ["other", "evals-user"] } };
    const b = new Browser();
    assert.equal((await login(b)).done.status, 302);
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 200);
  });

  it("is found at the Keycloak-style path (resource_access.evals.roles)", async () => {
    t = await startTestApp({ oidc: { rolesClaim: "resource_access.evals.roles" } });
    t.idp!.user = { sub: "k1", claims: { preferred_username: "k", resource_access: { evals: { roles: ["evals-user"] } } } };
    const b = new Browser();
    assert.equal((await login(b)).done.status, 302);
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 200);
  });

  it("missing role: access denied page, no cookie, no session and no user blob", async () => {
    t = await startTestApp({ oidc: { rolesClaim: "resource_access.evals.roles" } });
    t.idp!.user = { sub: "k2", claims: { name: "K", roles: ["evals-user"], resource_access: { evals: { roles: ["viewer"] } } } };
    const b = new Browser();
    const { done } = await login(b);
    assert.equal(done.status, 302);
    assert.equal(new URL(done.location!).pathname, "/auth/denied");
    assert.equal(b.cookie(t.baseUrl, "__Host-session"), undefined);
    assert.deepEqual(await keysUnder(""), []);
    const page = await b.get(done.location!);
    assert.equal(page.status, 403);
    assert.match(page.text, /<html/i);
  });
});

describe("sessions", () => {
  it("an expired session is refused (401 for the API, redirect to login for pages) and deleted", async () => {
    t = await startTestApp({ oidc: {} });
    const b = await t.signIn();
    const [key] = await keysUnder("sessions/");
    const doc = JSON.parse((await t.store.get(key!))!.body);
    await t.store.put(key!, JSON.stringify({ ...doc, expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const api = await b.get(`${t.baseUrl}/api/me`);
    assert.equal(api.status, 401);
    assert.equal(api.json.error.code, "unauthenticated");
    assert.deepEqual(await keysUnder("sessions/"), []);
    const page = await b.get(`${t.baseUrl}/`, { follow: false });
    assert.equal(page.status, 302);
    assert.equal(page.location, `${t.baseUrl}/auth/login?returnTo=%2F`);
  });

  it("deleting the session blob revokes access at once", async () => {
    t = await startTestApp({ oidc: {} });
    const b = await t.signIn();
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 200);
    for (const k of await keysUnder("sessions/")) await t.store.delete(k);
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 401);
  });

  it("without a session, /api/* is a coded 401, pages redirect to login with the path, static assets stay public", async () => {
    t = await startTestApp({ oidc: {} });
    const api = await t.api("GET", "/api/runs");
    assert.equal(api.status, 401);
    assert.equal(api.body.error.code, "unauthenticated");
    const page = await new Browser().get(`${t.baseUrl}/runs?x=1`, { follow: false });
    assert.equal(page.location, `${t.baseUrl}/auth/login?returnTo=${encodeURIComponent("/runs?x=1")}`);
    assert.equal((await new Browser().get(`${t.baseUrl}/styles.css`, { follow: false })).status, 200);
  });

  it("a tampered session cookie is just unauthenticated", async () => {
    t = await startTestApp({ oidc: {} });
    const b = new Browser();
    b.setCookie(t.baseUrl, "__Host-session", "not-a-real-token");
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 401);
  });
});

describe("returnTo", () => {
  const landing = async (returnTo: string) => {
    t = await startTestApp({ oidc: {} });
    return (await login(new Browser(), returnTo)).done.location;
  };
  it("keeps a relative path, including a hash route (deep links survive login)", async () => {
    assert.equal(await landing("/#/runs/abc"), `${t.baseUrl}/#/runs/abc`);
  });
  it("falls back to / for an absolute URL", async () => {
    assert.equal(await landing("https://evil.example/"), `${t.baseUrl}/`);
  });
  it("falls back to / for a protocol-relative URL", async () => {
    assert.equal(await landing("//evil.example"), `${t.baseUrl}/`);
  });
  it("falls back to / for a backslash trick", async () => {
    assert.equal(await landing("/\\evil.example"), `${t.baseUrl}/`);
  });
  it("falls back to / when missing", async () => {
    assert.equal(await landing(""), `${t.baseUrl}/`);
  });
});

/** POST /auth/logout the way the web client does: same-origin Origin, the session's CSRF token, a JSON body. */
async function logout(b: Browser, opts: { follow?: boolean } = {}) {
  const token = (await b.get(`${t.baseUrl}/api/me`)).json.csrfToken as string;
  return b.request(`${t.baseUrl}/auth/logout`, { method: "POST", body: {}, headers: { origin: t.baseUrl, "x-csrf-token": token }, ...opts });
}

/** Starts a login and reaches the IdP's /authorize, but never returns to the callback. */
async function abandonLogin(b: Browser) {
  const start = await b.get(`${t.baseUrl}/auth/login`, { follow: false });
  await b.get(start.location!, { follow: false });
}

describe("logout", () => {
  it("POST /auth/logout deletes the session blob and clears the cookie; the next login asks the IdP for credentials", async () => {
    t = await startTestApp({ oidc: {} });
    const b = await t.signIn();
    assert.equal((await keysUnder("sessions/")).length, 1);
    const r = await logout(b, { follow: false });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { redirectTo: "/auth/signed-out" });
    assert.deepEqual(await keysUnder("sessions/"), []);
    assert.equal(b.cookie(t.baseUrl, "__Host-session"), undefined);
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 401);
    const signedOut = await new Browser().get(`${t.baseUrl}/auth/signed-out`, { follow: false });
    assert.equal(signedOut.status, 200);
    assert.match(signedOut.text, /<html/i);

    const logoutCookie = b.setCookies.find((c) => c.startsWith("__Host-logged-out=1"))!;
    assert.ok(logoutCookie, "logout sets the logged-out marker");
    assert.match(logoutCookie, /; Max-Age=2592000/);
    assert.match(logoutCookie, /; HttpOnly/);
    assert.match(logoutCookie, /; Secure/);

    await login(b);
    assert.equal(t.idp!.authorizeRequests.at(-1)!.prompt, "login");
    assert.equal(b.cookie(t.baseUrl, "__Host-logged-out"), undefined, "a successful login clears the marker");

    await login(b);
    assert.equal(t.idp!.authorizeRequests.at(-1)!.prompt, undefined, "a relogin without a logout sends no prompt");
  });

  it("the first login sends no prompt", async () => {
    t = await startTestApp({ oidc: {} });
    await login(new Browser());
    assert.equal(t.idp!.authorizeRequests.at(-1)!.prompt, undefined);
  });

  it("an abandoned or denied login after a logout keeps the marker, so the next attempt still sends prompt=login", async () => {
    t = await startTestApp({ oidc: {} });
    const b = await t.signIn();
    await logout(b, { follow: false });
    await abandonLogin(b);
    assert.equal(t.idp!.authorizeRequests.at(-1)!.prompt, "login");
    assert.equal(b.cookie(t.baseUrl, "__Host-logged-out"), "1");

    t.idp!.user = { sub: "nope", claims: { name: "N", roles: ["viewer"] } };
    const { done } = await login(b);
    assert.equal(new URL(done.location!).pathname, "/auth/denied");
    assert.equal(b.cookie(t.baseUrl, "__Host-logged-out"), "1");
    await abandonLogin(b);
    assert.equal(t.idp!.authorizeRequests.at(-1)!.prompt, "login");
  });

  it("without a session, logout still succeeds", async () => {
    t = await startTestApp({ oidc: {} });
    const r = await new Browser().request(`${t.baseUrl}/auth/logout`, { method: "POST", headers: { origin: t.baseUrl } });
    assert.equal(r.status, 200);
  });

  it("OIDC_LOGOUT=idp sends the browser to the IdP's end-session endpoint with client_id and no id_token_hint", async () => {
    t = await startTestApp({ oidc: { logout: "idp" } });
    const b = await t.signIn();
    const r = await logout(b);
    const to = new URL(r.json.redirectTo);
    assert.equal(to.origin + to.pathname, `${t.idp!.issuer}/logout`);
    assert.equal(to.searchParams.get("client_id"), "evals-test");
    assert.equal(to.searchParams.has("id_token_hint"), false);
    assert.deepEqual(await keysUnder("sessions/"), []);
    assert.equal((await b.get(`${t.baseUrl}/api/me`)).status, 401);
    assert.equal((await b.get(r.json.redirectTo)).status, 200, "the stub IdP serves its end-session endpoint");
  });

  it("the startup sweep removes expired session blobs", async () => {
    t = await startTestApp({ oidc: {} });
    await t.signIn();
    const [key] = await keysUnder("sessions/");
    const doc = JSON.parse((await t.store.get(key!))!.body);
    await t.store.put(key!, JSON.stringify({ ...doc, expiresAt: new Date(Date.now() - 1000).toISOString() }));
    t = await t.restart();
    for (let i = 0; i < 50 && (await keysUnder("sessions/")).length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await keysUnder("sessions/"), []);
  });
});

describe("startup", () => {
  it("discovery fails when the issuer cannot be reached", async () => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    await assert.rejects(
      discoverOidc({ issuer: `http://127.0.0.1:${port}`, clientId: "c", clientSecret: "s", appUrl: "http://127.0.0.1:1", requiredRole: "r", rolesClaim: "roles", nameClaim: "name", sessionTtlHours: 8, logout: "local" }),
      /OIDC discovery failed.*127\.0\.0\.1/,
    );
  });
});
