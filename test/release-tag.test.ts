import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
const check = (...args: string[]) => spawnSync(process.execPath, ["scripts/check-release-tag.mjs", ...args], { encoding: "utf8" });

describe("the release tag check", () => {
  it("passes for v followed by the package version", () => {
    assert.equal(check(`v${version}`).status, 0);
  });

  it("fails for another version and names both", () => {
    const { status, stderr } = check("v999.0.0");
    assert.equal(status, 1);
    assert.ok(stderr.includes("v999.0.0") && stderr.includes(version), stderr);
  });
});
