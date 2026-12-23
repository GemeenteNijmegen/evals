import { createHash } from "node:crypto";

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Hash of a scenario as a run snapshots it. Rubric order means nothing (verdicts match by id), so it is sorted by criterion id first. */
export function scenarioHash(scenario: { rubric: { id: string }[] }): string {
  const rubric = [...scenario.rubric].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha256(JSON.stringify({ ...scenario, rubric }));
}
