import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { api, describeError, ValidationError } from "../web/src/api.ts";
import { ERROR_CODES } from "../src/core/errors.ts";
import { en } from "../web/src/i18n/en/index.ts";
import { nl } from "../web/src/i18n/nl/index.ts";

describe("describeError", () => {
  it("translates a known code with its params, per locale", () => {
    const e = { code: "unknown_version" as const, params: { version: "v9", family: "support" } };
    assert.match(describeError(e, "msg", "en"), /v9/);
    assert.match(describeError(e, "msg", "nl"), /v9/);
    assert.notEqual(describeError(e, "msg", "nl"), describeError(e, "msg", "en"));
  });

  it("falls back to the English message for a code it does not know", () => {
    assert.equal(describeError({ code: "from_the_future" as never }, "Something new broke", "nl"), "Something new broke");
  });

  it("shows the gateway detail untranslated inside a translated frame", () => {
    const e = { code: "gateway_error" as const, params: { detail: "502 Bad Gateway: upstream timed out" } };
    assert.equal(describeError(e, "x", "nl"), "De gateway gaf een fout: 502 Bad Gateway: upstream timed out");
    assert.equal(describeError(e, "x", "en"), "The gateway returned an error: 502 Bad Gateway: upstream timed out");
  });

  it("has an English and a Dutch message for every code", () => {
    for (const code of ERROR_CODES) {
      assert.equal(typeof (en.errors.codes as Record<string, unknown>)[code], "function", `en ${code}`);
      assert.equal(typeof (nl.errors.codes as Record<string, unknown>)[code], "function", `nl ${code}`);
    }
  });
});

describe("api calls", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const respond = (status: number, body: unknown) => {
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;
  };

  it("throws a ValidationError whose errors map paths to translated text", async () => {
    respond(422, { errors: { "rubric.1.id": { code: "duplicate_criterion_id", params: { id: "polite" }, message: 'duplicate criterion id "polite"' } } });
    await assert.rejects(api.scenarios(), (e: unknown) => {
      assert.ok(e instanceof ValidationError);
      assert.match(e.errors["rubric.1.id"]!, /polite/);
      return true;
    });
  });

  it("throws an Error with the translated message for other failures, and the English message for unknown codes", async () => {
    respond(404, { error: { code: "not_found", params: { what: "run" } }, message: "run not found" });
    await assert.rejects(api.run("x"), (e: unknown) => e instanceof Error && e.message.length > 0 && !(e instanceof ValidationError));
    respond(500, { error: { code: "from_the_future" }, message: "Odd failure" });
    await assert.rejects(api.run("x"), /Odd failure/);
  });
});
