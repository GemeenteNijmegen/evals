import { describeError } from "./api.ts";
import type { ApiErrorBody } from "../../src/core/errors.ts";
import { h } from "./dom.ts";
import { t } from "./i18n/index.ts";

/** What GET /api/models returned: the gateway's models (null when listing failed) and the .env defaults. */
export interface ModelsInfo {
  models: string[] | null;
  error: string | null;
  defaults: { simulator: string | null; judge: string | null };
}

export async function loadModels(): Promise<ModelsInfo> {
  try {
    const res = await fetch("/api/models");
    const body = (await res.json()) as { models?: string[]; defaults?: ModelsInfo["defaults"] } & Partial<ApiErrorBody>;
    const defaults = body.defaults ?? { simulator: null, judge: null };
    if (!res.ok || !Array.isArray(body.models)) return { models: null, error: body.error ? describeError(body.error, body.message ?? "") : `GET /api/models: ${res.status}`, defaults };
    return { models: body.models, error: null, defaults };
  } catch (e) {
    return { models: null, error: e instanceof Error ? e.message : String(e), defaults: { simulator: null, judge: null } };
  }
}

const LIST_ID = "gateway-models";

/**
 * The page-wide `<datalist>` of the gateway's models, shared by every picker. Kept on `document.body` so it
 * survives views replacing their root; refilled on each call.
 */
function modelsDatalist(models: string[]): void {
  let list = document.getElementById(LIST_ID);
  if (!list) list = document.body.appendChild(h("datalist", { id: LIST_ID }));
  list.replaceChildren(...models.map((m) => h("option", { value: m })));
}

/** Which remembered choice a picker shares: the same role reuses one value across New run and Try it. */
export type ModelRole = "model" | "simulator" | "judge";

const STORAGE_PREFIX = "evals.model.";

function recall(role: ModelRole): string {
  try {
    return localStorage.getItem(STORAGE_PREFIX + role) ?? "";
  } catch {
    return "";
  }
}

function remember(role: ModelRole, value: string): void {
  try {
    if (value) localStorage.setItem(STORAGE_PREFIX + role, value);
    else localStorage.removeItem(STORAGE_PREFIX + role);
  } catch {
    // Storage unavailable (private window, blocked site data): the picker still works, it just forgets.
  }
}

/**
 * A model picker: a text box that suggests the gateway's models as you type (a native `<datalist>`), so long
 * lists stay searchable. Any alias can still be typed, for gateways that accept models they do not list.
 * With `defaultModel`, leaving it empty means "use the .env default" (shown as the placeholder).
 * With `role`, the last value typed for that role is restored from this browser's localStorage and kept up to date.
 */
export function modelPicker(info: ModelsInfo, name: string, opts: { defaultModel?: string | null; role?: ModelRole } = {}): HTMLInputElement {
  const def = opts.defaultModel ?? null;
  const searchable = Boolean(info.models?.length);
  const placeholder = def ? t().runs.defaultPlaceholder(def) : searchable ? t().runs.typeToSearch : t().runs.aliasPlaceholder;
  const input = h("input", { type: "text", name, placeholder, autocomplete: "off", spellcheck: "false", class: "mono" });
  if (searchable) {
    modelsDatalist(info.models!);
    input.setAttribute("list", LIST_ID);
  }
  const role = opts.role;
  if (role) {
    input.value = recall(role);
    input.addEventListener("change", () => remember(role, input.value.trim()));
  }
  return input;
}

/** A one-line note under the model fields when the gateway list was unavailable (free text is used instead). */
export function modelsNote(info: ModelsInfo): HTMLElement | null {
  if (info.models) return info.models.length ? null : h("p", { class: "help" }, t().runs.noGatewayModels);
  return h("p", { class: "help" }, t().runs.couldNotLoadModels(info.error));
}
