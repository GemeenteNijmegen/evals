import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { storeFromUrl } from "../src/blob/from-url.ts";
import { createUserService, userId } from "../src/core/users.ts";

describe("user upsert", () => {
  it("creates the user on (issuer, subject), then refreshes name, username and email and keeps the id and createdAt", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "evals-users-"));
    try {
      const store = storeFromUrl(`file://${root}`);
      const users = createUserService(store);
      const first = await users.upsert({ issuer: "https://idp", subject: "s1", name: "Ann", username: "ann", email: "ann@x.nl" });
      assert.equal(first.id, userId("https://idp", "s1"));
      await new Promise((r) => setTimeout(r, 5));
      const second = await users.upsert({ issuer: "https://idp", subject: "s1", name: "Ann Smith", username: null, email: null });
      assert.equal(second.id, first.id);
      assert.equal(second.name, "Ann Smith");
      assert.equal(second.email, null);
      assert.equal(first.username, "ann");
      assert.equal(second.username, null);
      assert.equal(second.createdAt, first.createdAt);
      assert.ok(second.lastLoginAt > first.lastLoginAt);
      assert.deepEqual(await users.get(first.id), second);
      assert.equal((await store.list("users/")).length, 1);
      assert.equal(await users.nameOf(first.id), "Ann Smith");
      // A missing user record gives null (the UI says "Unknown user"), never the id hash.
      assert.equal(await users.nameOf(userId("https://idp", "gone")), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
