import { t } from "./i18n/index.ts";

/**
 * Names a field in a validation error by its label on screen, not its path in the request
 * ("Criterion 3, text or pattern" for `rubric.2.check.pattern`). Unknown paths come back as they are.
 */

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** A path in a scenario (as the editor and Try it send it), with or without a leading `scenario.`. */
export function scenarioFieldName(path: string): string {
  const ed = t().scenarios.editor;
  const ti = t().scenarios.tryIt;
  const parts = path.split(".");
  if (parts[0] === "scenario") parts.shift();
  const [head, a, b, c] = parts;
  if (head === undefined || head === "") return ed.scenarioKey;
  const top: Record<string, string> = {
    id: ed.idLabel,
    title: ed.titleLabel,
    category: ed.categoryLabel,
    systemPrompt: ed.promptLabel,
    model: ti.modelLabel,
    params: ti.paramsLabel,
    version: ti.versionLabel,
    simulatorModel: ti.simulatorLabel,
    judgeModel: ti.judgeLabel,
  };
  if (parts.length === 1 && top[head]) return top[head];
  if (head === "user") {
    if (a === "opening" && b !== undefined && /^\d+$/.test(b)) return ed.openingTurnLabel(Number(b) + 1);
    const user: Record<string, string> = { persona: ed.personaLabel, goal: ed.goalLabel, maxTurns: ed.maxTurnsLabel, opening: ed.openingHeading };
    if (a && user[a]) return user[a];
  }
  if (head === "rubric" && a !== undefined && /^\d+$/.test(a)) {
    const n = Number(a) + 1;
    return b === "id" ? ed.criterionIdLabel(n)
      : b === "critical" ? `${ed.criterionLabel(n)}, ${lower(ed.criticalLabel)}`
      : b === "stopOnFail" ? `${ed.criterionLabel(n)}, ${lower(ed.stopOnFailLabel)}`
      : b === "check" && (c === "text" || c === "pattern") ? `${ed.criterionLabel(n)}, ${lower(ed.matchValueLabel)}`
      : b === "check" && c === "max" ? `${ed.criterionLabel(n)}, ${lower(ed.maxWordsLabel)}`
      : b === "check" ? `${ed.criterionLabel(n)}, ${lower(ed.checkTypeLabel)}`
      : ed.criterionLabel(n);
  }
  if (head === "rubric" && parts.length === 1) return ed.rubric;
  return path;
}

/** A path in a New run request. */
export function runFieldName(path: string): string {
  const m = t().runs;
  const names: Record<string, string> = {
    label: m.label,
    model: m.modelUnderTest,
    params: m.modelParams,
    simulatorModel: m.simulatorModel,
    judgeModel: m.judgeModel,
    category: m.category,
    samplesPerScenario: m.samplesPerScenario,
    prompt: m.version,
    "prompt.family": m.family,
    "prompt.version": m.version,
    compareVersion: m.compareVersionAria,
    baselineRunId: m.compareRunAria,
  };
  return names[path] ?? path;
}
