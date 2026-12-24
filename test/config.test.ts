import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, loadConfig } from "../src/core/config.ts";

test("simulator and judge params default to {} (current Claude models reject non-default sampling params)", () => {
  const config = loadConfig({});
  assert.deepEqual(config.simulator.params, {});
  assert.deepEqual(config.judge.params, {});
});

test("simulator and judge params outside the allowed list stop the app from starting", () => {
  assert.throws(() => loadConfig({ JUDGE_PARAMS: '{"api_base":"http://x"}' }), /JUDGE_PARAMS: unknown model parameter api_base/);
});

test("simulator and judge params are read from the environment as given", () => {
  const config = loadConfig({ SIMULATOR_PARAMS: '{"temperature": 0}', JUDGE_PARAMS: '{"reasoning_effort": "low"}' });
  assert.deepEqual(config.simulator.params, { temperature: 0 });
  assert.deepEqual(config.judge.params, { reasoning_effort: "low" });
});

test("STORE defaults to file://./data and is read as given", () => {
  assert.equal(loadConfig({}).store, "file://./data");
  assert.equal(loadConfig({ STORE: "file:///var/evals" }).store, "file:///var/evals");
});

test("CONTENT_DIR is gone: setting it changes nothing and nothing requires it", () => {
  assert.equal("scenariosDir" in loadConfig({ CONTENT_DIR: "x" }), false);
});

const OIDC_ENV: Record<string, string> = { OIDC_ISSUER: "https://idp.example/realm", OIDC_CLIENT_ID: "evals", OIDC_CLIENT_SECRET: "s3cret", APP_URL: "https://evals.example/", OIDC_REQUIRED_ROLE: "evals-user" };

test("without OIDC_ISSUER there is no auth config (local mode)", () => {
  assert.equal(loadConfig({}).oidc, undefined);
});

test("OIDC_ISSUER turns auth mode on, with defaults for the optional settings", () => {
  assert.deepEqual(loadConfig(OIDC_ENV).oidc, {
    issuer: "https://idp.example/realm",
    clientId: "evals",
    clientSecret: "s3cret",
    appUrl: "https://evals.example",
    requiredRole: "evals-user",
    rolesClaim: "roles",
    nameClaim: "name",
    sessionTtlHours: 8,
    logout: "local",
  });
});

test("OIDC_LOGOUT is local or idp", () => {
  assert.equal(loadConfig({ ...OIDC_ENV, OIDC_LOGOUT: "idp" }).oidc?.logout, "idp");
  assert.throws(() => loadConfig({ ...OIDC_ENV, OIDC_LOGOUT: "both" }), /OIDC_LOGOUT/);
});

test("optional OIDC settings are read", () => {
  const config = loadConfig({ ...OIDC_ENV, OIDC_ROLES_CLAIM: "resource_access.evals.roles", OIDC_NAME_CLAIM: "given_name", SESSION_TTL_HOURS: "2" });
  assert.equal(config.oidc?.rolesClaim, "resource_access.evals.roles");
  assert.equal(config.oidc?.nameClaim, "given_name");
  assert.equal(config.oidc?.sessionTtlHours, 2);
});

for (const missing of ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "APP_URL", "OIDC_REQUIRED_ROLE"]) {
  test(`auth mode without ${missing} is a ConfigError naming it`, () => {
    const env = { ...OIDC_ENV };
    delete env[missing];
    assert.throws(() => loadConfig(env), (e: Error) => e instanceof ConfigError && e.message.includes(missing));
  });
}

test("auth mode binds 0.0.0.0 by default and needs no ALLOW_UNAUTHENTICATED for another HOST", () => {
  assert.equal(loadConfig(OIDC_ENV).host, "0.0.0.0");
  assert.equal(loadConfig({ ...OIDC_ENV, HOST: "10.0.0.5" }).host, "10.0.0.5");
});
