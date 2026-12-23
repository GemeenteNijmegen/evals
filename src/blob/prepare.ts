import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probeStore } from "./probe.ts";
import type { BlobStore } from "./store.ts";

const EXAMPLES = fileURLToPath(new URL("../../examples/content", import.meta.url));

/**
 * Startup for the server and the CLI: refuses a store without create-only writes, then seeds an empty one.
 * "Empty" means nothing under `content/`; the example scenarios and prompts are copied there, once.
 */
export async function prepareStore(store: BlobStore, seedDir = EXAMPLES): Promise<void> {
  await probeStore(store);
  if ((await store.list("content/")).length > 0) return;
  const copy = async (rel: string): Promise<void> => {
    for (const entry of await readdir(path.join(seedDir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await copy(child);
      else await store.putIfAbsent(`content/${child}`, await readFile(path.join(seedDir, child), "utf8"));
    }
  };
  await copy("");
}
