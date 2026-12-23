import type { PromptState, PromptVersionRef } from "../../src/core/run-types.ts";
import { api } from "./api.ts";
import { h } from "./dom.ts";
import { t } from "./i18n/index.ts";

/** Family id → title, for naming prompt versions by their family's title (docs/agents/ui.md: names, not IDs). */
let familyTitles = new Map<string, string>();

/** Loads the family titles; call before rendering version names. A failure keeps the ids as names. */
export async function loadFamilyTitles(): Promise<void> {
  try {
    const { families } = await api.prompts();
    familyTitles = new Map(families.map((f) => [f.id, f.title]));
  } catch {
    // Names fall back to the family id.
  }
}

/** `Family title · version`; the family id when its title is unknown (a deleted family). */
export const versionText = (p: PromptVersionRef) => `${familyTitles.get(p.family) ?? p.family} · ${p.version}`;

/**
 * A run named in plain text: its label, and for a prompt run its version, because the two runs of a version
 * comparison share one label (`Explain policy first · v2`). Where a version badge stands next to the label, use the label alone.
 */
export const runName = (r: { label: string; prompt?: PromptVersionRef | null; promptName?: string | null }) => {
  const version = r.prompt?.version ?? r.promptName;
  return version ? `${r.label} · ${version}` : r.label;
};

const marker = (state: PromptState): string | null => (state === "unchanged" ? null : t().prompts.state[state]);

/** The "(edited since)" / "(version no longer exists)" note after a version, or nothing when the file still matches. */
export function stateMarker(state: PromptState | null | undefined): Node[] {
  const text = state ? marker(state) : null;
  return text ? [h("span", { class: `prompt-state state-${state}` }, text)] : [];
}

/** The badge of a run that tested a prompt version, with its state marker; empty for a model run. */
export const versionBadge = (prompt: PromptVersionRef | null, state?: PromptState | null): Node[] =>
  prompt ? [h("span", { class: "badge prompt-version" }, versionText(prompt)), ...stateMarker(state)] : [];

/** Plain `Family title · version (marker)` for a table cell or definition list. */
export const versionLine = (p: PromptVersionRef, state?: PromptState | null): (Node | string)[] => [versionText(p), ...(stateMarker(state).length ? [" ", ...stateMarker(state)] : [])];
