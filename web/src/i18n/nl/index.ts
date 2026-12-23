/*
 * Dutch style note
 * - Address the reader as "je", never "u".
 * - Buttons and menu items use the infinitive: "Opslaan", "Run starten", "Huidig maken".
 * - Sentence case, no Title Case.
 * - Keep loanwords: prompt, model, token, gateway, latency.
 * - Domain terms and labels come from GLOSSARY.md (run, gesprek, oordeel, beoordelaar, ...).
 */
import type { Messages } from "../en/index.ts";
import { app } from "./app.ts";
import { auth } from "./auth.ts";
import { common } from "./common.ts";
import { errors } from "./errors.ts";
import { labels } from "./labels.ts";
import { nav } from "./nav.ts";
import { prompts } from "./prompts.ts";
import { results } from "./results.ts";
import { runs } from "./runs.ts";
import { scenarios } from "./scenarios.ts";

export const nl = { common, nav, labels, app, auth, runs, results, scenarios, prompts, errors } satisfies Messages;
