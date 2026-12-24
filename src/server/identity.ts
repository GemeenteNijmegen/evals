import type express from "express";
import { apiError } from "../core/errors.ts";
import { safeEqual, type SessionService } from "../core/sessions.ts";
import type { AuthUser, UserService } from "../core/users.ts";
import { parseCookies, SESSION_COOKIE } from "./oidc.ts";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** The signed-in user; set by the identity middleware on every request. Routes read only this. */
      user: AuthUser;
      /** Auth mode only: the session's CSRF token (served by `GET /api/me`). */
      csrfToken?: string;
    }
  }
}

/**
 * Local-mode identity: every request acts as the `local` user, which is written on first use when missing. The OIDC
 * implementation (auth mode) replaces this one behind the same `req.user` contract.
 */
export function localIdentity(users: UserService): express.RequestHandler {
  let local: Promise<AuthUser> | undefined;
  return (req, _res, next) => {
    local ??= users.ensureLocalUser().then(
      (u) => ({ id: u.id, name: u.name, username: u.username ?? "local", email: u.email, roles: [] }),
      (e) => {
        local = undefined;
        throw e;
      },
    );
    local.then((u) => {
      req.user = u;
      next();
    }, next);
  };
}

/** Static files that carry no data; an unauthenticated browser may load them (the access-denied page needs them). */
const PUBLIC_ASSET = /\.(css|js|map|ico|svg|png|jpg|woff2?)$/i;

/**
 * Auth-mode identity: resolves the `__Host-session` cookie to a session and its user and sets `req.user`. Without a
 * valid session, `/api/*` and any non-GET request get a coded 401 `unauthenticated`, and other GETs are redirected to
 * `/auth/login?returnTo=<path>`. `/auth/*` (the login routes) is not behind it.
 */
export function oidcIdentity(deps: { sessions: SessionService; users: UserService }): express.RequestHandler {
  return async (req, res, next) => {
    try {
      if (req.path.startsWith("/auth/")) return next();
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      const session = token ? await deps.sessions.lookup(token) : undefined;
      const user = session ? await deps.users.get(session.userId) : undefined;
      if (session && user) {
        req.user = { id: user.id, name: user.name, username: user.username, email: user.email, roles: [] };
        req.csrfToken = session.csrfToken;
        return next();
      }
      const path = req.path.toLowerCase(); // routes match in any case, so /API/... is the API too
      const page = (req.method === "GET" || req.method === "HEAD") && !path.startsWith("/api/") && path !== "/api";
      if (!page) return void res.status(401).json(apiError("unauthenticated", "sign in to continue"));
      if (PUBLIC_ASSET.test(req.path)) return next();
      res.redirect(`/auth/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
    } catch (e) {
      next(e);
    }
  };
}

/**
 * Auth-mode CSRF guard, after `oidcIdentity` (it needs the session's token). Every non-GET/HEAD request needs: `Origin`
 * equal to the app's origin (missing is rejected), `Sec-Fetch-Site: same-origin` when present, a JSON content type, and
 * an `X-CSRF-Token` equal to the session's. Failures are 403 `csrf_failed`. Requests without a session never get here
 * (they were answered 401), and `/auth/*` is outside it (`logoutCsrfGuard` covers logout).
 */
export function csrfGuard(oidc: { appUrl: string }): express.RequestHandler {
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.path.startsWith("/auth/")) return next();
    reject(req, res, oidc.appUrl, req.csrfToken) ? undefined : next();
  };
}

/**
 * CSRF guard for `POST /auth/logout`, mounted ahead of the identity middleware (the logout route lives in `authRoutes`).
 * With a session it applies the same checks as `csrfGuard`. Without one it still checks where the request comes from:
 * the browser leaves the SameSite cookie out of a cross-site request, but logout would clear it all the same.
 */
export function logoutCsrfGuard(oidc: { appUrl: string }, sessions: SessionService): express.RequestHandler {
  return async (req, res, next) => {
    try {
      if (req.method === "GET" || req.method === "HEAD") return next();
      const cookie = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      const session = cookie ? await sessions.lookup(cookie) : undefined;
      const refused = session ? reject(req, res, oidc.appUrl, session.csrfToken) : refuse(res, wrongSource(req, oidc.appUrl));
      if (!refused) next();
    } catch (e) {
      next(e);
    }
  };
}

/** Why a request does not come from a page of the app itself, or undefined when it does. */
function wrongSource(req: express.Request, appUrl: string): string | undefined {
  if (req.headers.origin !== new URL(appUrl).origin) return "origin";
  return (req.headers["sec-fetch-site"] ?? "same-origin") !== "same-origin" ? "sec-fetch-site" : undefined;
}

/** Sends 403 `csrf_failed` and returns true when there is a reason to. */
function refuse(res: express.Response, reason: string | undefined): boolean {
  if (!reason) return false;
  res.status(403).json(apiError("csrf_failed", `request rejected (${reason}): writes must come from the app itself`));
  return true;
}

/** Sends 403 `csrf_failed` and returns true when the request fails any of the CSRF layers. */
function reject(req: express.Request, res: express.Response, appUrl: string, sessionToken: string | undefined): boolean {
  const token = req.headers["x-csrf-token"];
  const badToken = typeof token !== "string" || !sessionToken || !safeEqual(token, sessionToken);
  return refuse(res, wrongSource(req, appUrl) ?? (!req.is("application/json") ? "content type" : badToken ? "token" : undefined));
}
