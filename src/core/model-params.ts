import { fieldError } from "./errors.ts";

/**
 * The request-body params a run, Try it or the configuration may set. An allow-list, because the gateway also reads
 * fields from the body that choose where a request goes or which key it uses.
 */
export const MODEL_PARAMS = ["temperature", "top_p", "max_tokens", "max_completion_tokens", "reasoning_effort", "seed", "stop"] as const;

/** The keys of `params` that are not allowed. */
export const unknownParams = (params: object): string[] => Object.keys(params).filter((k) => !(MODEL_PARAMS as readonly string[]).includes(k));

export const unknownParamsMessage = (names: string[]) => `unknown model parameter ${names.join(", ")} (allowed: ${MODEL_PARAMS.join(", ")})`;

export const unknownParamsError = (names: string[]) =>
  fieldError("unknown_params", unknownParamsMessage(names), { names: names.join(", "), allowed: MODEL_PARAMS.join(", ") });
