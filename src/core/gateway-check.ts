import type { AppConfig } from "./config.ts";
import { GatewayError, listModels } from "./gateway.ts";

/** A model the caller needs, with the setting or flag that names it (for the error message). */
export interface RequiredModel {
  model: string;
  source: string;
}

/**
 * Fails fast when the gateway is unusable: `GET /v1/models` must answer (reachable, `/v1` routes, valid key) and
 * every required model must be in the list. Throws GatewayError with a message naming what to fix; returns the
 * listed models otherwise. Makes no chat calls, so it costs nothing.
 */
export async function verifyGateway(gateway: AppConfig["gateway"] & { baseUrl: string }, required: RequiredModel[] = []): Promise<string[]> {
  let models: string[];
  try {
    models = await listModels(gateway);
  } catch (e) {
    const hint =
      e instanceof GatewayError && (e.status === 401 || e.status === 403)
        ? "check GATEWAY_API_KEY"
        : e instanceof GatewayError && e.status === 404
          ? "check GATEWAY_BASE_URL: the gateway has no /v1/models route there"
          : "check GATEWAY_BASE_URL and that the gateway is running";
    throw new GatewayError(`gateway at ${gateway.baseUrl} is not available (${(e as Error).message}); ${hint}`, (e as GatewayError).status);
  }
  const listed = new Set(models);
  const missing = required.filter((r) => !listed.has(r.model));
  if (missing.length) {
    const what = missing.map((r) => `"${r.model}" (${r.source})`).join(", ");
    throw new GatewayError(`gateway at ${gateway.baseUrl} does not offer ${what}; it offers: ${models.join(", ") || "no models"}`);
  }
  return models;
}

/** The .env default simulator and judge models, for the server's startup check. */
export function defaultRoleModels(config: AppConfig): RequiredModel[] {
  return [
    config.simulator.model ? { model: config.simulator.model, source: "SIMULATOR_MODEL" } : null,
    config.judge.model ? { model: config.judge.model, source: "JUDGE_MODEL" } : null,
  ].filter((r): r is RequiredModel => r !== null);
}
