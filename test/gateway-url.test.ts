import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gatewayUrl } from "../src/core/gateway.ts";

describe("gatewayUrl", () => {
  it("puts every gateway path under /v1, whether or not the base URL ends in /v1", () => {
    for (const base of ["https://gw.example", "https://gw.example/", "https://gw.example/v1", "https://gw.example/v1/"]) {
      assert.equal(gatewayUrl(base, "chat/completions"), "https://gw.example/v1/chat/completions");
      assert.equal(gatewayUrl(base, "models"), "https://gw.example/v1/models");
    }
    assert.equal(gatewayUrl("https://gw.example/proxy", "models"), "https://gw.example/proxy/v1/models");
  });
});
