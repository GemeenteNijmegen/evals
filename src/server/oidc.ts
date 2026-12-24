/**
 * Auth mode: the app as an OpenID Connect relying party. `openid-client` does discovery, the authorization-code flow
 * with PKCE, state and nonce checks, and ID-token validation; this file adds the routes around it:
 *
 *   GET /auth/login?returnTo=...   starts a login (writes nothing to the store; the state is in an encrypted cookie)
 *   GET /auth/callback             validates the ID token, checks the required role, upserts the user, creates the session
 *   POST /auth/logout              deletes the session, clears the cookie, answers `{ redirectTo }` (signed-out page or the IdP)
 *   GET /auth/signed-out           "signed out" page (the web client renders it)
 *   GET /auth/denied              "access denied" page (the web client renders it; 403)
 *
 * No access or refresh token is kept: the ID token is read once at the callback and dropped.
 */
import { printable } from "../core/printable.ts";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import express from "express";
import * as client from "openid-client";
import { isLoopbackHost, type OidcConfig } from "../core/config.ts";
import type { SessionService } from "../core/sessions.ts";
import type { UserService } from "../core/users.ts";

export const SESSION_COOKIE = "__Host-session";
export const LOGIN_COOKIE = "__Host-login";
const LOGIN_STATE_MINUTES = 10;
/** Marks a browser that logged out, so its next login sends `prompt=login`; cleared by the next successful login. */
const LOGGED_OUT_COOKIE = "__Host-logged-out";
const LOGGED_OUT_DAYS = 30;

/** The provider's discovered metadata; made once at startup (a failure there is fatal). */
export interface OidcProvider {
  configuration: client.Configuration;
}

/** Runs OIDC discovery for the configured issuer. Rejects with a message naming the issuer when it fails. */
export async function discoverOidc(cfg: OidcConfig): Promise<OidcProvider> {
  try {
    // openid-client insists on https. Plain http is allowed only for an issuer on this machine (a local Keycloak, the test stub).
    const insecure = cfg.issuer.startsWith("http://") && isLoopbackHost(new URL(cfg.issuer).hostname);
    const configuration = await client.discovery(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret, undefined, insecure ? { execute: [client.allowInsecureRequests] } : undefined);
    return { configuration };
  } catch (e) {
    const cause = (e as Error & { cause?: { message?: string } }).cause?.message;
    throw new Error(`OIDC discovery failed for ${cfg.issuer}: ${(e as Error).message}${cause ? ` (${cause})` : ""}`);
  }
}

/** A relative path (query and hash allowed) that starts with `/` but not `//` or `/\`; anything else becomes `/`. */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\") || /[\u0000-\u001f\u007f]/.test(value)) return "/";
  return value;
}

/** The value at a dot path (`resource_access.evals.roles`) in the ID-token claims. */
export function claimAt(claims: unknown, dotPath: string): unknown {
  let cur: unknown = claims;
  for (const part of dotPath.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** The roles in a claim: a list of strings, or a single string. */
function rolesOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((r): r is string => typeof r === "string") : [];
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    // Only spaces and tabs. `trim` also removes characters that a browser sees as part of the name, and then another
    // subdomain could set a cookie that passes for a `__Host-` one.
    const name = part.slice(0, eq).replace(/^[ \t]+/, "");
    if (!(name in out)) {
      try {
        out[name] = decodeURIComponent(part.slice(eq + 1).trim());
      } catch {}
    }
  }
  return out;
}

interface LoginState {
  verifier: string;
  state: string;
  nonce: string;
  returnTo: string;
}

/** AES-256-GCM, keyed from the client secret (so every instance of a deployment can open it). */
const sealKey = (secret: string) => createHash("sha256").update(`evals-login-state|${secret}`).digest();

function seal(secret: string, data: LoginState): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(secret), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

function unseal(secret: string, value: string | undefined): LoginState | undefined {
  if (!value) return undefined;
  try {
    const raw = Buffer.from(value, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", sealKey(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as LoginState;
    return typeof data.verifier === "string" && typeof data.state === "string" && typeof data.nonce === "string" && typeof data.returnTo === "string" ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Options shared by every cookie this app sets. */
export const COOKIE_BASE = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

export function authRoutes(deps: { config: OidcConfig; provider: OidcProvider; users: UserService; sessions: SessionService; webDir: string }): express.Router {
  const { config: cfg, provider, users, sessions, webDir } = deps;
  const router = express.Router();
  const shell = (res: express.Response, status: number) => res.status(status).sendFile("index.html", { root: webDir });
  const redirectUri = () => `${cfg.appUrl}/auth/callback`; // read per request: the public URL, never the Host header

  router.get("/auth/login", async (req, res, next) => {
    try {
      const verifier = client.randomPKCECodeVerifier();
      const state = client.randomState();
      const nonce = client.randomNonce();
      // After a logout the IdP must ask for credentials, not silently sign the previous user back in.
      const afterLogout = parseCookies(req.headers.cookie)[LOGGED_OUT_COOKIE] === "1";
      const url = client.buildAuthorizationUrl(provider.configuration, {
        redirect_uri: redirectUri(),
        scope: "openid profile email",
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
        ...(afterLogout ? { prompt: "login" } : {}),
      });
      res.cookie(LOGIN_COOKIE, seal(cfg.clientSecret, { verifier, state, nonce, returnTo: safeReturnTo(req.query.returnTo) }), { ...COOKIE_BASE, maxAge: LOGIN_STATE_MINUTES * 60_000 });
      res.redirect(url.href);
    } catch (e) {
      next(e);
    }
  });

  router.get("/auth/callback", async (req, res, next) => {
    try {
      const login = unseal(cfg.clientSecret, parseCookies(req.headers.cookie)[LOGIN_COOKIE]);
      res.clearCookie(LOGIN_COOKIE, COOKIE_BASE); // a login state is good for one callback
      if (!login) {
        console.warn("login failed: no login state cookie (expired, or the browser dropped it: Safari refuses Secure cookies over plain http)");
        return shell(res, 400);
      }
      let claims: Record<string, unknown>;
      try {
        const tokens = await client.authorizationCodeGrant(provider.configuration, new URL(cfg.appUrl + req.originalUrl), {
          pkceCodeVerifier: login.verifier,
          expectedState: login.state,
          expectedNonce: login.nonce,
          idTokenExpected: true,
        });
        claims = { ...tokens.claims() };
      } catch (e) {
        console.warn(printable(`login failed: ${(e as Error).message}`));
        return shell(res, 400);
      }
      const roles = rolesOf(claimAt(claims, cfg.rolesClaim));
      if (!roles.includes(cfg.requiredRole)) {
        console.warn(printable(`access denied for ${String(claims.sub)}: no ${cfg.requiredRole} in ${cfg.rolesClaim} of the ID token (found [${roles.join(", ")}])`));
        return res.redirect("/auth/denied");
      }
      const name = [claimAt(claims, cfg.nameClaim), claims.preferred_username, claims.sub].find((v): v is string => typeof v === "string" && v !== "");
      const str = (v: unknown) => (typeof v === "string" && v ? v : null);
      const user = await users.upsert({ issuer: String(claims.iss), subject: String(claims.sub), name: name!, username: str(claims.preferred_username), email: str(claims.email) });
      const { token } = await sessions.create(user.id);
      res.cookie(SESSION_COOKIE, token, { ...COOKIE_BASE, maxAge: cfg.sessionTtlHours * 3600_000 });
      res.clearCookie(LOGGED_OUT_COOKIE, COOKIE_BASE); // cleared only once a login has succeeded
      res.redirect(login.returnTo);
    } catch (e) {
      next(e);
    }
  });

  // Ends the session whether or not there is one. The client navigates to `redirectTo` (a plain redirect can't carry the
  // client's fetch to the IdP's origin).
  router.post("/auth/logout", async (req, res, next) => {
    try {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (token) await sessions.destroy(token);
      res.clearCookie(SESSION_COOKIE, COOKIE_BASE);
      res.cookie(LOGGED_OUT_COOKIE, "1", { ...COOKIE_BASE, maxAge: LOGGED_OUT_DAYS * 86_400_000 });
      let redirectTo = "/auth/signed-out";
      if (cfg.logout === "idp") {
        try {
          redirectTo = client.buildEndSessionUrl(provider.configuration, { client_id: cfg.clientId }).href;
        } catch (e) {
          console.warn(`IdP logout unavailable, signing out locally only: ${(e as Error).message}`); // no end_session_endpoint
        }
      }
      res.json({ redirectTo });
    } catch (e) {
      next(e);
    }
  });

  router.get("/auth/signed-out", (_req, res) => shell(res, 200));
  router.get("/auth/denied", (_req, res) => shell(res, 403));
  return router;
}
