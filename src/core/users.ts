/**
 * Users: one blob per person at `users/<sha256(issuer|subject)>.json`. The id is that hash, so the same person always
 * gets the same id and attribution elsewhere (`createdBy`, `reviewerId`) is a plain string.
 */
import type { BlobStore } from "../blob/store.ts";
import { keys } from "../blob/keys.ts";
import { SCHEMA_VERSION, userDocSchema, type UserDoc } from "./documents.ts";
import { sha256 } from "./hash.ts";

/** What the identity middleware puts on `req.user`; routes and services read only this. */
export interface AuthUser {
  id: string;
  name: string;
  /** The `preferred_username` claim (shown in the nav); null when absent. `local` for the local user. */
  username: string | null;
  email: string | null;
  roles: string[];
}

export const userId = (issuer: string, subject: string) => sha256(`${issuer}|${subject}`);
export const LOCAL_USER_ID = userId("local", "local");

export interface UserService {
  /** Writes the `local` user when missing (create-only: an existing one is left untouched) and returns it. */
  ensureLocalUser(): Promise<UserDoc>;
  get(id: string): Promise<UserDoc | undefined>;
  /**
   * Records a login: writes the user keyed on `(issuer, subject)` when new, otherwise refreshes `name`, `username`,
   * `email` and `lastLoginAt` (id and `createdAt` stay). Returns the stored user.
   */
  upsert(login: { issuer: string; subject: string; name: string; username: string | null; email: string | null }): Promise<UserDoc>;
  /** Display name of a user; null when the blob is missing or unreadable (the UI says "Unknown user"). */
  nameOf(id: string): Promise<string | null>;
}

function parseUser(body: string): UserDoc | undefined {
  try {
    return userDocSchema.parse(JSON.parse(body));
  } catch {
    return undefined;
  }
}

export function createUserService(store: BlobStore): UserService {
  async function get(id: string): Promise<UserDoc | undefined> {
    const got = await store.get(keys.user(id));
    return got ? parseUser(got.body) : undefined;
  }
  return {
    get,
    async upsert({ issuer, subject, name, username, email }) {
      const id = userId(issuer, subject);
      const key = keys.user(id);
      const now = new Date().toISOString();
      for (;;) {
        const got = await store.get(key);
        const existing = got ? parseUser(got.body) : undefined;
        const doc: UserDoc = { schemaVersion: SCHEMA_VERSION, id, issuer, subject, name, username, email, createdAt: existing?.createdAt ?? now, lastLoginAt: now };
        const body = JSON.stringify(doc, null, 2);
        // Create-only or compare-and-swap, so two simultaneous logins of one person cannot lose each other's write.
        if (got ? await store.putIfMatch(key, body, got.etag) : await store.putIfAbsent(key, body)) return doc;
      }
    },
    async ensureLocalUser() {
      const now = new Date().toISOString();
      const doc: UserDoc = { schemaVersion: SCHEMA_VERSION, id: LOCAL_USER_ID, issuer: "local", subject: "local", name: "local", username: "local", email: null, createdAt: now, lastLoginAt: now };
      await store.putIfAbsent(keys.user(LOCAL_USER_ID), JSON.stringify(doc, null, 2));
      return (await get(LOCAL_USER_ID)) ?? doc;
    },
    async nameOf(id) {
      return (await get(id))?.name ?? null;
    },
  };
}
