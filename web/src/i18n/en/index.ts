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

/** English catalog: the source of truth. `nl/` must match its shape. One file per area. */
export const en = { common, nav, labels, app, auth, runs, results, scenarios, prompts, errors };

/** Catalog shape. String values are plain `string` (not literals) so Dutch text typechecks; functions keep their signatures. */
export type Messages = typeof en;
