import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { printable } from "../src/core/printable.ts";
import { parseCookies } from "../src/server/oidc.ts";
import { startTestApp, type TestApp } from "./harness/app.ts";

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

describe("response headers", () => {
  for (const mode of ["local", "auth"] as const)
    it(`forbids showing the app in a frame (${mode} mode)`, async () => {
      t = await startTestApp(mode === "auth" ? { oidc: {} } : {});
      for (const p of ["/", "/api/me", "/auth/denied", "/styles.css"]) {
        const r: Response = await fetch(t.baseUrl + p, { redirect: "manual" });
        assert.equal(r.headers.get("x-frame-options"), "DENY", p);
        // Express replaces the policy on its own error pages with a stricter one.
        assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'|default-src 'none'/, p);
      }
    });
});

describe("requests without a session", () => {
  it("get a 401 from the API however the path is written", async () => {
    t = await startTestApp({ oidc: {} });
    for (const p of ["/api/scenarios", "/API/scenarios", "/Api", "/API/scenarios/a.css", "/api/prompts/a.js"]) {
      const r: Response = await fetch(t.baseUrl + p, { redirect: "manual" });
      assert.equal(r.status, 401, p);
    }
  });
});

describe("parseCookies", () => {
  it("strips only spaces and tabs before a name", () => {
    assert.deepEqual(parseCookies("a=1; b=2;\tc=3"), { a: "1", b: "2", c: "3" });
    for (const c of ["\u00a0", "\u0085", "\ufeff", "\u000b", "\u000c"]) assert.equal(parseCookies(`${c}__Host-session=x`)["__Host-session"], undefined, JSON.stringify(c));
  });

  it("keeps the first of two cookies with the same name", () => {
    assert.equal(parseCookies("a=1; a=2").a, "1");
  });
});

describe("printable", () => {
  it("shows control characters, line breaks and direction marks as escapes, and leaves other text alone", () => {
    assert.equal(printable("\u001b[31mred\r\nnext\u009b\u202e"), "\\u001b[31mred\\u000d\\nnext\\u009b\\u202e");
    assert.equal(printable("Één café, 日本 🙂"), "Één café, 日本 🙂");
  });
});
