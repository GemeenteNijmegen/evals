import { GatewayError, type ChatMessage, type GatewayClient, type Usage } from "./gateway.ts";
import { FIRST_MESSAGE_REQUEST, simulatorSystemPrompt, STOP_MARKER } from "./llm-prompts.ts";
import { MAX_TURNS } from "./limits.ts";
import type { Scenario } from "./schema.ts";

export interface ModelSpec {
  model: string;
  params: Record<string, unknown>;
}

export type Role = "underTest" | "simulator" | "judge";

/** Usage and cost summed over all calls of one role. cost is null if any of its calls reported none. */
export interface RoleTotals {
  calls: number;
  usage: Usage;
  cost: number | null;
}
export type PerRole = Record<Role, RoleTotals>;

export const emptyTotals = (): RoleTotals => ({ calls: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, cost: 0 });
export const emptyPerRole = (): PerRole => ({ underTest: emptyTotals(), simulator: emptyTotals(), judge: emptyTotals() });

export function addCall(t: RoleTotals, c: { usage: Usage; cost: number | null }): void {
  t.calls++;
  t.usage.promptTokens += c.usage.promptTokens;
  t.usage.completionTokens += c.usage.completionTokens;
  t.usage.totalTokens += c.usage.totalTokens;
  t.cost = t.cost === null || c.cost === null ? null : t.cost + c.cost;
}

export interface Turn {
  role: "user" | "assistant";
  content: string;
}

export interface PlayedConversation {
  turns: Turn[];
  /** Why play ended: the simulator sent the stop marker, the user-turn limit was reached, or a stop-on-fail check failed. */
  stopReason: "simulator-stop" | "max-turns" | "check-failed";
  /** Model name the gateway reported for the model under test (last reply). */
  reportedModel: string | null;
  totals: PerRole;
}

/** The run was cancelled while the conversation was being played. */
export class CancelledError extends Error {
  constructor() {
    super("the run was cancelled");
    this.name = "CancelledError";
  }
}

/**
 * Plays one conversation: scripted opening turns first, then simulator-written user turns,
 * stopping at the stop marker or after `maxTurns` user turns (openings included), at most MAX_TURNS.
 * The conversation always ends with an assistant reply.
 */
export async function playConversation(input: {
  gateway: GatewayClient;
  scenario: Scenario;
  systemPrompt: string;
  underTest: ModelSpec;
  simulator: ModelSpec;
  totals?: PerRole;
  /** Called with the turns so far after each assistant reply; true ends play with stop reason `check-failed`. */
  shouldStop?: (turns: readonly Turn[]) => boolean;
  /** Asked before every turn after the first; true ends play with a CancelledError. */
  cancelled?: () => Promise<boolean>;
}): Promise<PlayedConversation> {
  const { gateway, scenario, systemPrompt } = input;
  const totals = input.totals ?? emptyPerRole();
  const turns: Turn[] = [];
  let reportedModel: string | null = null;
  let stopReason: PlayedConversation["stopReason"] = "max-turns";

  const maxTurns = Math.min(scenario.user.maxTurns, MAX_TURNS);
  for (let userTurns = 0; userTurns < maxTurns; userTurns++) {
    if (userTurns > 0 && (await input.cancelled?.())) throw new CancelledError();
    const scripted = scenario.user.opening[userTurns];
    let userText: string;
    if (scripted !== undefined) {
      userText = scripted;
    } else {
      const sim = await gateway.complete({
        model: input.simulator.model,
        params: input.simulator.params,
        messages: simulatorMessages(scenario, turns),
      });
      addCall(totals.simulator, sim);
      userText = sim.content.trim();
      if (userText.includes(STOP_MARKER)) {
        stopReason = "simulator-stop";
        break;
      }
      if (!userText) throw new GatewayError("simulator returned an empty message");
    }
    turns.push({ role: "user", content: userText });

    const reply = await gateway.complete({
      model: input.underTest.model,
      params: input.underTest.params,
      messages: [{ role: "system", content: systemPrompt }, ...turns],
    });
    addCall(totals.underTest, reply);
    reportedModel = reply.model;
    turns.push({ role: "assistant", content: reply.content });
    if (input.shouldStop?.(turns)) {
      stopReason = "check-failed";
      break;
    }
  }
  return { turns, stopReason, reportedModel, totals };
}

/** The simulator plays the user, so roles flip: the user's own turns are "assistant", the model's replies are "user". */
function simulatorMessages(scenario: Scenario, turns: Turn[]): ChatMessage[] {
  const history: ChatMessage[] = turns.map((t) => ({ role: t.role === "user" ? "assistant" : "user", content: t.content }));
  if (history.length === 0) history.push({ role: "user", content: FIRST_MESSAGE_REQUEST });
  return [{ role: "system", content: simulatorSystemPrompt(scenario.user.persona, scenario.user.goal) }, ...history];
}
