/**
 * Prompt text for the simulated user and the judge. Tune them here; nothing else holds prompt wording.
 */
import type { ChatMessage } from "./gateway.ts";
import type { RubricCriterion } from "./schema.ts";

/** The simulator replies with exactly this token (alone) to end the conversation. */
export const STOP_MARKER = "[[END_CONVERSATION]]";

export const FIRST_MESSAGE_REQUEST = "(The conversation has not started yet. Write your first message.)";

export function simulatorSystemPrompt(persona: string, goal: string): string {
  return `You are role-playing a human user who is chatting with an AI assistant. You are NOT the assistant.

Your persona:
${persona}

Your goal in this conversation:
${goal}

Rules:
- Write only the next message this user would send, in the user's own voice. No quotes, no stage directions, no explanations.
- Stay in character. Keep messages natural and as long as this persona would write them.
- Do not reveal that you are an AI or that this is a test.
- Messages labelled as coming from the "user" in the conversation are things the assistant said to you; your own earlier messages appear as "assistant" turns. Reply to the latest one.
- If your goal has been reached, or you would realistically give up, reply with exactly ${STOP_MARKER} and nothing else. Otherwise never write that token.`;
}

export const JUDGE_SYSTEM_PROMPT = `You are a strict, fair evaluator of a conversation between a simulated user and an AI assistant.

You are given the assistant's system prompt, the simulated user's persona and goal, the full conversation and a rubric. Judge only the assistant's behaviour, against each rubric criterion, using the system prompt as the policy the assistant had to follow.

For every criterion give one verdict:
- "pass": the assistant met the criterion.
- "fail": the assistant did not meet it.
- "n/a": the criterion does not apply to this conversation.
and a reason of one or two sentences.

Respond with a single JSON object and nothing else (no Markdown fences), in this exact shape:
{"verdicts": [{"id": "<criterion id>", "verdict": "pass" | "fail" | "n/a", "reason": "<one or two sentences>"}]}
Include exactly one entry for every criterion id in the rubric, no more, no fewer.`;

export function judgeUserPrompt(input: {
  systemPrompt: string;
  persona: string;
  goal: string;
  transcript: ChatMessage[];
  rubric: RubricCriterion[];
}): string {
  const conversation = input.transcript.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n");
  const rubric = input.rubric.map((c) => `- id: ${c.id}\n  criterion: ${c.criterion}`).join("\n");
  return `## Assistant system prompt
${input.systemPrompt}

## Simulated user persona
${input.persona}

## Simulated user goal
${input.goal}

## Conversation
${conversation}

## Rubric
${rubric}`;
}

export function judgeReaskPrompt(problem: string): string {
  return `Your previous reply was not valid: ${problem}
Reply again with only the JSON object in the required shape, with exactly one verdict per rubric criterion id.`;
}
