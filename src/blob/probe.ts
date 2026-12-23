import { randomBytes } from "node:crypto";
import { keys } from "./keys.ts";
import type { BlobStore } from "./store.ts";

/**
 * Refuses a store without create-only writes: review uniqueness and edit-conflict
 * protection depend on them. Throws unless the second write of the same key is rejected.
 */
export async function probeStore(store: BlobStore): Promise<void> {
  const key = keys.probe(randomBytes(8).toString("hex"));
  try {
    if (!(await store.putIfAbsent(key, "1"))) throw new Error("Store probe failed: a fresh probe key was refused.");
    if (await store.putIfAbsent(key, "2")) {
      throw new Error("Store probe failed: the store does not support create-only writes (putIfAbsent overwrote an existing key). Refusing to start.");
    }
  } finally {
    await store.delete(key);
  }
}
