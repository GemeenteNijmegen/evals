import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Stub OpenID Connect provider: discovery, JWKS, an `/authorize` that approves immediately as the current test user,
 * and `/token`, which checks the PKCE verifier and client secret and issues an RS256 ID token (`node:crypto` only).
 *
 *   const idp = await startStubIdp();
 *   idp.user = { sub: "u1", claims: { name: "Ann", roles: ["evals-user"] } };   // who the next /authorize approves
 *   idp.authorizeRequests                      // recorded query of every /authorize call (prompt, scope, ...)
 *   idp.tamper = { nonce: "wrong" }            // ID-token claims forced to other values (nonce mismatch tests)
 *   idp.stateOverride = "forged"               // state echoed back by /authorize instead of the request's
 *   await idp.close();
 */
export interface StubIdp {
  issuer: string;
  /** Who /authorize approves: the ID token's `sub`, plus any other claims (name, email, roles, nested role objects...). */
  user: { sub: string; claims: Record<string, unknown> };
  /** Registered client (default `evals-test` / `test-secret`); /token rejects other credentials. */
  clientId: string;
  clientSecret: string;
  /** Query of each /authorize request, in order. */
  authorizeRequests: Record<string, string>[];
  /** Query of each /logout (end-session) request, in order. */
  logoutRequests: Record<string, string>[];
  /** Claims overriding the ID token's own (e.g. `{ nonce: "wrong" }`). */
  tamper: Record<string, unknown>;
  /** State /authorize sends back instead of the request's. */
  stateOverride?: string;
  /** Requests that reached /token. */
  tokenRequests: number;
  close(): Promise<void>;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export async function startStubIdp(): Promise<StubIdp> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "stub-key", use: "sig", alg: "RS256" };
  const codes = new Map<string, { nonce?: string; challenge: string; redirectUri: string; clientId: string; user: StubIdp["user"] }>();
  const idp: StubIdp = {
    issuer: "",
    user: { sub: "user-1", claims: { name: "Test User", email: "test@example.org", roles: ["evals-user"] } },
    clientId: "evals-test",
    clientSecret: "test-secret",
    authorizeRequests: [],
    logoutRequests: [],
    tamper: {},
    tokenRequests: 0,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };

  const sign = (claims: Record<string, unknown>) => {
    const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "stub-key" }));
    const body = b64u(JSON.stringify(claims));
    const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey).toString("base64url");
    return `${head}.${body}.${sig}`;
  };
  const json = (res: http.ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", idp.issuer);
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (url.pathname === "/.well-known/openid-configuration") {
        return json(res, 200, {
          issuer: idp.issuer,
          authorization_endpoint: `${idp.issuer}/authorize`,
          token_endpoint: `${idp.issuer}/token`,
          jwks_uri: `${idp.issuer}/jwks`,
          end_session_endpoint: `${idp.issuer}/logout`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/logout") {
        idp.logoutRequests.push(Object.fromEntries(url.searchParams));
        return void res.writeHead(200, { "content-type": "text/plain" }).end("signed out of the IdP");
      }
      if (url.pathname === "/jwks") return json(res, 200, { keys: [jwk] });
      if (url.pathname === "/authorize") {
        const q = Object.fromEntries(url.searchParams);
        idp.authorizeRequests.push(q);
        if (q.client_id !== idp.clientId || q.response_type !== "code" || q.code_challenge_method !== "S256" || !q.code_challenge || !q.redirect_uri) return json(res, 400, { error: "invalid_request" });
        const code = randomBytes(16).toString("hex");
        codes.set(code, { nonce: q.nonce, challenge: q.code_challenge, redirectUri: q.redirect_uri, clientId: q.client_id, user: structuredClone(idp.user) });
        const back = new URL(q.redirect_uri);
        back.searchParams.set("code", code);
        if (q.state !== undefined) back.searchParams.set("state", idp.stateOverride ?? q.state);
        back.searchParams.set("iss", idp.issuer);
        return void res.writeHead(302, { location: back.toString() }).end();
      }
      if (url.pathname === "/token" && req.method === "POST") {
        idp.tokenRequests++;
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        let id = form.get("client_id") ?? "";
        let secret = form.get("client_secret") ?? "";
        const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "");
        if (basic) [id = "", secret = ""] = Buffer.from(basic[1]!, "base64").toString("utf8").split(":").map(decodeURIComponent);
        const entry = codes.get(form.get("code") ?? "");
        if (id !== idp.clientId || secret !== idp.clientSecret) return json(res, 401, { error: "invalid_client" });
        if (!entry || form.get("grant_type") !== "authorization_code" || form.get("redirect_uri") !== entry.redirectUri) return json(res, 400, { error: "invalid_grant" });
        codes.delete(form.get("code")!);
        if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== entry.challenge) return json(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        const now = Math.floor(Date.now() / 1000);
        const idToken = sign({ iss: idp.issuer, aud: idp.clientId, sub: entry.user.sub, iat: now, exp: now + 300, ...(entry.nonce ? { nonce: entry.nonce } : {}), ...entry.user.claims, ...idp.tamper });
        return json(res, 200, { token_type: "Bearer", access_token: randomBytes(8).toString("hex"), expires_in: 300, id_token: idToken });
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  idp.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return idp;
}
