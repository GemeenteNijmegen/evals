import { printable } from "./printable.ts";
import type { z } from "zod";
import type { BlobStore } from "../blob/store.ts";

export type DocResult<T> = { ok: true; doc: T; etag: string } | { ok: false; errors: string[] } | { ok: "missing" };

/**
 * Reads JSON documents from the store through a per-process LRU keyed by `key + ETag`. The caller passes the ETag it
 * saw in a `list`; a hit costs no GET. A changed file has a new ETag, so it is simply a new entry and nothing needs
 * invalidating. A document that fails to parse is reported once (a log line) and returned as invalid, never cached
 * as valid.
 */
export function createDocCache(store: BlobStore, opts: { max?: number; warn?: (message: string) => void } = {}) {
  const max = opts.max ?? 2000;
  const warn = opts.warn ?? ((m: string) => console.warn(printable(`warning: ${m}`)));
  const lru = new Map<string, unknown>(); // insertion order = recency
  const reported = new Set<string>();

  const touch = (k: string, v: unknown) => {
    lru.delete(k);
    lru.set(k, v);
    while (lru.size > max) lru.delete(lru.keys().next().value!);
  };

  return {
    /** `etag` is the one a listing returned; omit it to always read. */
    async read<S extends z.ZodType>(key: string, schema: S, etag?: string): Promise<DocResult<z.output<S>>> {
      if (etag !== undefined) {
        const hit = lru.get(`${key}\0${etag}`);
        if (hit !== undefined) {
          touch(`${key}\0${etag}`, hit);
          return { ok: true, doc: hit as z.output<S>, etag };
        }
      }
      const got = await store.get(key);
      if (!got) return { ok: "missing" };
      const bad = (errors: string[]): DocResult<never> => {
        const id = `${key}\0${got.etag}`;
        if (!reported.has(id)) {
          reported.add(id);
          warn(`${key}: ${errors.join("; ")}`);
        }
        return { ok: false, errors };
      };
      let raw: unknown;
      try {
        raw = JSON.parse(got.body);
      } catch (e) {
        return bad([`not valid JSON: ${(e as Error).message}`]);
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) return bad(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
      touch(`${key}\0${got.etag}`, parsed.data);
      return { ok: true, doc: parsed.data, etag: got.etag };
    },
    /** Entries currently held (for tests). */
    size: () => lru.size,
  };
}
export type DocCache = ReturnType<typeof createDocCache>;
