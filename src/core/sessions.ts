/**
 * Sessions: one blob per login at `sessions/<sha256(token)>.json`. The cookie holds the random token; the token itself
 * is never a key (keys show up in access logs and listings). The lifetime is absolute. Revoking a session or a user is
 * deleting the blob(s); expired blobs are deleted when looked up, and `sweep` removes the rest at startup.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { BlobStore } from "../blob/store.ts";
import { keys } from "../blob/keys.ts";
import { SCHEMA_VERSION, sessionDocSchema, type SessionDoc } from "./documents.ts";
import { sha256 } from "./hash.ts";

export interface SessionService {
  /** Writes a new session for the user and returns the cookie token. */
  create(userId: string): Promise<{ token: string; session: SessionDoc }>;
  /** The live session for a cookie token; undefined when unknown, malformed or expired (an expired one is deleted). */
  lookup(token: string): Promise<SessionDoc | undefined>;
  /** Deletes the session of a cookie token (logout). */
  destroy(token: string): Promise<void>;
  /** Deletes every expired or unreadable session blob; returns how many. */
  sweep(): Promise<number>;
}

/** Constant-time string equality, for CSRF tokens. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createSessionService(store: BlobStore, ttlHours: number, now: () => number = Date.now): SessionService {
  const keyOf = (token: string) => keys.session(sha256(token));
  const read = async (key: string): Promise<SessionDoc | undefined> => {
    const got = await store.get(key);
    if (!got) return undefined;
    try {
      return sessionDocSchema.parse(JSON.parse(got.body));
    } catch {
      return undefined;
    }
  };
  return {
    async create(userId) {
      const token = randomBytes(32).toString("base64url");
      const created = now();
      const session: SessionDoc = {
        schemaVersion: SCHEMA_VERSION,
        userId,
        csrfToken: randomBytes(32).toString("base64url"),
        createdAt: new Date(created).toISOString(),
        expiresAt: new Date(created + ttlHours * 3600_000).toISOString(),
      };
      await store.put(keyOf(token), JSON.stringify(session, null, 2));
      return { token, session };
    },
    async lookup(token) {
      if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return undefined;
      const key = keyOf(token);
      const session = await read(key);
      if (!session) return undefined;
      if (Date.parse(session.expiresAt) <= now()) {
        await store.delete(key);
        return undefined;
      }
      return session;
    },
    async destroy(token) {
      await store.delete(keyOf(token));
    },
    async sweep() {
      let removed = 0;
      for (const { key } of await store.list("sessions/")) {
        const session = await read(key);
        if (!session || Date.parse(session.expiresAt) <= now()) {
          await store.delete(key);
          removed++;
        }
      }
      return removed;
    },
  };
}
