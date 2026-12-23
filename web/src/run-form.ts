import type { CreateRunInput } from "../../src/core/run-types.ts";
import { t } from "./i18n/index.ts";

/** The parts of a prompt family the run form needs. Versions are listed oldest first. */
export interface RunFormFamily {
  id: string;
  current: string;
  versions: { id: string }[];
}

export type Comparison = { kind: "none" } | { kind: "run"; runId: string | null } | { kind: "version"; version: string };

export interface RunFormState {
  mode: "model" | "prompt";
  label: string;
  model: string;
  params: Record<string, unknown>;
  simulatorModel: string;
  judgeModel: string;
  category: string;
  samples: number;
  family: string;
  version: string;
  comparison: Comparison;
}

/** Versions that can be tested: everything except the current one, newest first. */
export const testableVersions = (f: RunFormFamily): string[] => f.versions.map((v) => v.id).filter((v) => v !== f.current).reverse();

/** Versions to compare against: everything except the one under test; current first, then newest first. */
export function compareVersionChoices(f: RunFormFamily, underTest: string): string[] {
  const rest = f.versions.map((v) => v.id).filter((v) => v !== underTest && v !== f.current).reverse();
  return f.current === underTest ? rest : [f.current, ...rest];
}

/** Scenario counts per category among the scenarios in scope (all, or one prompt family's). */
export function categoryCounts(scenarios: { category: string; systemPrompt: string }[], family: string | null): { total: number; categories: { category: string; count: number }[] } {
  const inScope = family === null ? scenarios : scenarios.filter((s) => s.systemPrompt === family);
  const counts = new Map<string, number>();
  for (const s of inScope) counts.set(s.category, (counts.get(s.category) ?? 0) + 1);
  return { total: inScope.length, categories: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([category, count]) => ({ category, count })) };
}

/**
 * Builds the API request from the form state, sending only what the chosen mode and comparison use. The form requires
 * a label (`field: "label"` marks that error for the label field); the API and CLI keep it optional with a default.
 */
export function buildRunRequest(s: RunFormState, family: RunFormFamily | undefined): { ok: true; input: CreateRunInput } | { ok: false; error: string; field?: "label" } {
  if (!s.label.trim()) return { ok: false, error: t().runs.labelRequired, field: "label" };
  const prompt = s.mode === "prompt";
  if (prompt) {
    if (!family || testableVersions(family).length === 0) return { ok: false, error: t().runs.noTestableVersion };
    if (!testableVersions(family).includes(s.version)) return { ok: false, error: t().runs.chooseVersionToTest };
  }
  const c: Comparison = !prompt && s.comparison.kind === "version" ? { kind: "none" } : s.comparison;
  if (c.kind === "run" && c.runId === null) return { ok: false, error: t().runs.chooseRunToCompare };
  if (c.kind === "version" && (!family || !compareVersionChoices(family, s.version).includes(c.version))) return { ok: false, error: t().runs.chooseVersionToCompare };
  const sim = s.simulatorModel.trim();
  const judge = s.judgeModel.trim();
  const input: CreateRunInput = {
    label: s.label.trim(),
    model: s.model,
    params: s.params,
    ...(sim ? { simulatorModel: sim } : {}),
    ...(judge ? { judgeModel: judge } : {}),
    ...(s.category ? { category: s.category } : {}),
    samplesPerScenario: s.samples,
    baselineRunId: c.kind === "run" ? c.runId : null,
    ...(prompt ? { prompt: { family: s.family, version: s.version } } : {}),
    ...(c.kind === "version" ? { compareVersion: c.version } : {}),
  };
  return { ok: true, input };
}
