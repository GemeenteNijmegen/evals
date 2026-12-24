import { printable } from "../core/printable.ts";
import { parseArgs } from "node:util";
import { storeFromUrl } from "../blob/from-url.ts";
import { prepareStore } from "../blob/prepare.ts";
import { ConfigError, loadConfig, loadDotEnv, requireGateway } from "../core/config.ts";
import { listModels } from "../core/gateway.ts";
import { verifyGateway, type RequiredModel } from "../core/gateway-check.ts";
import { fieldMessages } from "../core/errors.ts";
import { RunInputError } from "../core/run-engine.ts";
import { parseVersionId, type CreateRunInput, type RunDetail } from "../core/run-types.ts";
import { migratePrompts } from "../core/migrate-prompts.ts";
import { createServices } from "../core/services.ts";

// Lines can hold text from models, the gateway and file names.
const print = (line: string) => console.log(printable(line));
const printError = (line: string) => console.error(printable(line));

const USAGE = `Usage: npm run eval -- --model <alias> [options]
       npm run eval -- --list-models
       npm run eval -- migrate-prompts

Starts an eval run through the run engine (same store as the server) and waits for it to finish.
With --compare-version two runs are started and followed (the comparison version first, then the version under test).

migrate-prompts turns every flat prompts/<id>.md into a prompt family prompts/<id>/ (v1.md and prompt.yaml) and
prints each move. Group drafts into their family by hand afterwards (git mv keeps history).

Options:
  --model <alias>      model under test (required)
  --params '<json>'    model parameters, a JSON object (default: {})
  --simulator-model <alias>  model playing the user (default: SIMULATOR_MODEL)
  --judge-model <alias>      model judging the conversations (default: JUDGE_MODEL)
  --list-models        print the models the gateway offers and exit
  --category <c>       only scenarios of this category (default: all)
  --samples <n>        conversations per scenario (default: 1)
  --baseline <runId>   id of a run to compare against
  --prompt <family>/<version>  test a prompt version (not the current one): only the family's scenarios run,
                       the model under test gets <version>, the judge the current version
  --compare-version <version>  with --prompt: also run <version> of the same family (the current one, or another)
                       with identical settings and use it as the baseline (cannot be combined with --baseline)
  --label <text>       run label
  -h, --help           show this help
`;

class UsageError extends Error {
  errors: Record<string, string>;
  constructor(errors: Record<string, string>) {
    super("invalid arguments");
    this.errors = errors;
  }
}

function parseCli(argv: string[]): CreateRunInput | "help" | "list-models" {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        model: { type: "string" },
        params: { type: "string" },
        category: { type: "string" },
        samples: { type: "string" },
        baseline: { type: "string" },
        label: { type: "string" },
        prompt: { type: "string" },
        "compare-version": { type: "string" },
        "with-baseline": { type: "boolean" },
        "simulator-model": { type: "string" },
        "judge-model": { type: "string" },
        "list-models": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (e) {
    throw new UsageError({ arguments: (e as Error).message });
  }
  if (values.help) return "help";
  if (values["list-models"]) return "list-models";
  const errors: Record<string, string> = {};
  if (!values.model?.trim()) errors.model = "required: the model alias to evaluate";
  let params: Record<string, unknown> = {};
  if (values.params !== undefined) {
    try {
      const p = JSON.parse(values.params);
      if (p && typeof p === "object" && !Array.isArray(p)) params = p;
      else errors.params = "must be a JSON object";
    } catch {
      errors.params = "must be valid JSON (an object)";
    }
  }
  const posInt = (v: string | undefined, name: string, fallback: number | null) => {
    if (v === undefined) return fallback;
    if (!/^\d+$/.test(v) || Number(v) < 1) errors[name] = "must be a positive integer";
    return Number(v);
  };
  const samples = posInt(values.samples, "samples", 1)!;
  const baseline = values.baseline?.trim() || null;
  if (baseline !== null && !/^[0-9a-hjkmnp-tv-z]{26}$/.test(baseline)) errors.baseline = "must be a run id (the id printed when that run started)";
  let prompt: CreateRunInput["prompt"];
  if (values.prompt !== undefined) {
    const parsed = parseVersionId(values.prompt);
    if (parsed) prompt = parsed;
    else if (/^[^=\s]+=[^=\s]+$/.test(values.prompt)) errors.prompt = "the old <a>=<b> syntax is gone; use --prompt <family>/<version>, e.g. --prompt support-assistant/shorter";
    else errors.prompt = "must be <family>/<version>, a prompt family and one of its versions separated by '/'";
  }
  if (values["with-baseline"]) errors["with-baseline"] = "removed; use --compare-version <version> (with --prompt <family>/<version>) to also run another version with identical settings";
  const compareVersion = values["compare-version"]?.trim();
  if (values["compare-version"] !== undefined && !compareVersion) errors["compare-version"] = "must be a version id";
  else if (compareVersion && values.prompt === undefined) errors["compare-version"] = "requires --prompt <family>/<version>";
  if (Object.keys(errors).length) throw new UsageError(errors);
  return {
    label: values.label,
    model: values.model!.trim(),
    params,
    ...(values["simulator-model"]?.trim() ? { simulatorModel: values["simulator-model"].trim() } : {}),
    ...(values["judge-model"]?.trim() ? { judgeModel: values["judge-model"].trim() } : {}),
    category: values.category || undefined,
    samplesPerScenario: samples,
    baselineRunId: baseline,
    ...(prompt ? { prompt } : {}),
    ...(compareVersion ? { compareVersion } : {}),
  };
}

function summarize(run: RunDetail): string[] {
  const lines: string[] = [];
  const done = run.conversations.filter((c) => c.status === "done");
  const errored = run.conversations.filter((c) => c.status === "errored");
  // Both runs of a version comparison share a label; the prompt line tells them apart.
  lines.push("", `Run ${run.id}: ${run.label}`, ...(run.prompt ? [`  prompt: ${run.prompt.family}/${run.prompt.version}`] : []), `  model: ${run.model}`, `  conversations: ${done.length} done, ${errored.length} errored`);
  const perCriterion = new Map<string, { pass: number; total: number }>();
  let pass = 0;
  let total = 0;
  for (const c of done) {
    for (const j of c.judgements) {
      if (j.verdict === "n/a") continue;
      const e = perCriterion.get(j.criterionId) ?? { pass: 0, total: 0 };
      e.total++;
      total++;
      if (j.verdict === "pass") (e.pass++, pass++);
      perCriterion.set(j.criterionId, e);
    }
  }
  if (total) {
    lines.push("  pass counts:");
    for (const [id, e] of [...perCriterion].sort(([a], [b]) => a.localeCompare(b))) lines.push(`    ${id}: ${e.pass}/${e.total}`);
    lines.push(`  overall: ${pass}/${total} verdicts passed`);
  }
  if (errored.length) {
    lines.push("  errored conversations:");
    for (const c of errored) lines.push(`    ${c.scenarioId}#${c.sampleIndex}: ${c.error}`);
  }
  lines.push(`Run id: ${run.id}`);
  return lines;
}

async function runMigratePrompts(): Promise<number> {
  try {
    const { moved, skipped } = await migratePrompts(storeFromUrl(loadConfig().store));
    for (const m of moved) print(`prompts/${m.from} -> prompts/${m.to}`);
    for (const k of skipped) print(`skipped prompts/${k.file}: ${k.reason}`);
    if (!moved.length && !skipped.length) print("nothing to migrate: no flat prompt files");
    return 0;
  } catch (e) {
    printError(`error: ${(e as Error).message}`);
    return 1;
  }
}

async function main(argv: string[]): Promise<number> {
  loadDotEnv();
  // The CLI is local only: with auth on, its writes would carry no user.
  if (process.env.OIDC_ISSUER?.trim()) {
    printError("error: the CLI does not run with OIDC_ISSUER set: its writes would be unattributed. Unset OIDC_ISSUER to use it locally; deployed instances are used through the web app.");
    return 1;
  }
  if (argv[0] === "migrate-prompts") return argv.length === 1 ? runMigratePrompts() : (printError("error: migrate-prompts takes no arguments"), 2);
  let input;
  try {
    input = parseCli(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(USAGE);
    for (const [f, m] of Object.entries(e.errors)) printError(`error: ${f}: ${m}`);
    return 2;
  }
  if (input === "help") {
    console.log(USAGE);
    return 0;
  }

  if (input === "list-models") {
    try {
      const config = loadConfig();
      for (const id of await listModels(requireGateway(config))) {
        const tags = [id === config.simulator.model && "simulator default", id === config.judge.model && "judge default"].filter(Boolean);
        print(tags.length ? `${id}  (${tags.join(", ")})` : id);
      }
      return 0;
    } catch (e) {
      printError(`error: ${(e as Error).message}`);
      return 1;
    }
  }
  // Fail fast: the gateway must answer and offer every model this run uses, before anything is written.
  try {
    const config = loadConfig();
    if (config.gateway.baseUrl) {
      const pick = (chosen: string | undefined, flag: string, fallback: string | undefined, envVar: string): RequiredModel | null =>
        chosen ? { model: chosen, source: flag } : fallback ? { model: fallback, source: envVar } : null;
      const required = [
        { model: input.model, source: "--model" },
        pick(input.simulatorModel, "--simulator-model", config.simulator.model, "SIMULATOR_MODEL"),
        pick(input.judgeModel, "--judge-model", config.judge.model, "JUDGE_MODEL"),
      ].filter((r): r is RequiredModel => r !== null);
      await verifyGateway({ ...config.gateway, baseUrl: config.gateway.baseUrl }, required);
    }
  } catch (e) {
    printError(`error: ${(e as Error).message}`);
    return 1;
  }
  let services;
  try {
    // Do not resume: a server may be running on the same store and its in-flight
    // conversations are not ours to play.
    const config = loadConfig();
    const store = storeFromUrl(config.store);
    await prepareStore(store);
    services = createServices(config, { resume: false, store, inProcessQueue: true });
  } catch (e) {
    printError(`error: ${(e as Error).message}`);
    return 1;
  }
  const { engine } = services;
  try {
    let ids: { id: string; baselineId: string | null };
    try {
      ids = await engine.createRun(input, (await services.users.ensureLocalUser()).id);
    } catch (e) {
      if (e instanceof RunInputError) {
        console.error(USAGE);
        for (const [f, m] of Object.entries(fieldMessages(e.errors))) printError(`error: ${f}: ${m}`);
        return 2;
      }
      if (e instanceof ConfigError) {
        printError(`error: ${e.message}`);
        return 1;
      }
      throw e;
    }
    // The comparison run (when --compare-version) is created, and so queued, first.
    const runIds = ids.baselineId === null ? [ids.id] : [ids.baselineId, ids.id];
    for (const id of runIds) {
      const start = (await engine.progress(id))!;
      print(`Run ${id} started: ${start.total} conversations${ids.baselineId === null ? "" : id === ids.id ? " (tested)" : " (comparison)"}`);
    }
    // Progress is read from the store, not pushed: poll until every run has nothing pending or running.
    const reported = new Set<string>();
    const tally = new Map<string, { finished: number; errored: number }>();
    for (;;) {
      let finished = true;
      for (const id of runIds) {
        const run = (await engine.getRun(id))!;
        const p = run.progress;
        if (p.pending + p.running > 0) finished = false;
        for (const c of run.conversations) {
          if ((c.status !== "done" && c.status !== "errored") || reported.has(c.id)) continue;
          reported.add(c.id);
          const n = tally.get(id) ?? { finished: 0, errored: 0 };
          tally.set(id, n);
          n.finished++;
          if (c.status === "errored") n.errored++;
          const counts = `[${n.finished}/${p.total}, ${n.errored} errored]`;
          const prefix = runIds.length > 1 ? `run ${id} ` : "";
          print(`${prefix}${c.status === "done" ? "done   " : "ERRORED"} ${c.scenarioId}#${c.sampleIndex} ${counts}${c.error ? ` ${c.error}` : ""}`);
        }
      }
      if (finished) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    for (const id of runIds) for (const l of summarize((await engine.getRun(id))!)) print(l);
    return 0;
  } finally {
    await services.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    printError(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
