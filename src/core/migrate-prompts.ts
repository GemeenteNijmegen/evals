import { stringify } from "yaml";
import { keys } from "../blob/keys.ts";
import type { BlobStore } from "../blob/store.ts";
import { promptIdSchema } from "./schema.ts";

export interface PromptMigration {
  /** Flat files moved into a family folder, as paths relative to the prompts folder. */
  moved: { from: string; to: string }[];
  /** Flat files left alone, with the reason. */
  skipped: { file: string; reason: string }[];
}

/**
 * Turns every flat `content/prompts/<id>.md` into the family `content/prompts/<id>/` (the file becomes `v1.md`; the
 * manifest gets title = id, category `uncategorised`, current `v1`). Drafts are grouped into families by hand
 * afterwards. Running it again finds no flat files and does nothing.
 */
export async function migratePrompts(store: BlobStore): Promise<PromptMigration> {
  const result: PromptMigration = { moved: [], skipped: [] };
  const prefix = keys.promptsPrefix();
  const flat = (await store.list(prefix)).map((k) => k.key.slice(prefix.length)).filter((f) => !f.includes("/") && f.endsWith(".md"));
  for (const file of flat.sort()) {
    const id = file.slice(0, -3);
    if (!promptIdSchema.safeParse(id).success) {
      result.skipped.push({ file, reason: "the name is not lowercase letters, digits and dashes; rename it first" });
      continue;
    }
    if ((await store.list(`${prefix}${id}/`)).length) {
      result.skipped.push({ file, reason: `prompts/${id} already exists` });
      continue;
    }
    const flatKey = `${prefix}${file}`;
    const body = (await store.get(flatKey))!.body;
    await store.putIfAbsent(keys.promptVersion(id, "v1"), body);
    await store.putIfAbsent(keys.promptMeta(id), stringify({ title: id, category: "uncategorised", current: "v1" }));
    await store.delete(flatKey);
    result.moved.push({ from: file, to: `${id}/v1.md` });
  }
  return result;
}
