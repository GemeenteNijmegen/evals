import { z } from "zod";
import type { ChatMessage, GatewayClient } from "./gateway.ts";
import { JUDGE_SYSTEM_PROMPT, judgeReaskPrompt, judgeUserPrompt } from "./llm-prompts.ts";
import { addCall, type ModelSpec, type RoleTotals, type Turn } from "./player.ts";
import type { Scenario } from "./schema.ts";

export const verdictSchema = z.enum(["pass", "fail", "n/a"]);
export type Verdict = z.infer<typeof verdictSchema>;

const judgeOutputSchema = z.object({
  verdicts: z.array(z.object({ id: z.string(), verdict: verdictSchema, reason: z.string().trim().min(1) })),
});

export interface Judgement {
  criterionId: string;
  verdict: Verdict;
  reason: string;
}

/** The judge produced unusable output twice. */
export class JudgeOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgeOutputError";
  }
}

/** Returns one judgement per rubric criterion, in rubric order. One re-ask on invalid output, then throws. */
export async function judgeConversation(input: {
  gateway: GatewayClient;
  judge: ModelSpec;
  scenario: Scenario;
  systemPrompt: string;
  turns: Turn[];
  totals: RoleTotals;
}): Promise<Judgement[]> {
  const { scenario } = input;
  const messages: ChatMessage[] = [
    { role: "system", content: JUDGE_SYSTEM_PROMPT },
    {
      role: "user",
      content: judgeUserPrompt({
        systemPrompt: input.systemPrompt,
        persona: scenario.user.persona,
        goal: scenario.user.goal,
        transcript: input.turns,
        rubric: scenario.rubric,
      }),
    },
  ];

  let problem = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await input.gateway.complete({ model: input.judge.model, params: input.judge.params, messages });
    addCall(input.totals, res);
    const parsed = parse(res.content, scenario.rubric.map((c) => c.id));
    if (parsed.ok) return parsed.value;
    problem = parsed.problem;
    messages.push({ role: "assistant", content: res.content }, { role: "user", content: judgeReaskPrompt(problem) });
  }
  throw new JudgeOutputError(`judge returned invalid output twice: ${problem}`);
}

function parse(content: string, ids: string[]): { ok: true; value: Judgement[] } | { ok: false; problem: string } {
  let json: unknown;
  try {
    json = JSON.parse(stripFence(content));
  } catch {
    return { ok: false, problem: "not valid JSON" };
  }
  const r = judgeOutputSchema.safeParse(json);
  if (!r.success) return { ok: false, problem: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  const byId = new Map<string, (typeof r.data.verdicts)[number]>();
  for (const v of r.data.verdicts) {
    if (byId.has(v.id)) return { ok: false, problem: `duplicate verdict for "${v.id}"` };
    byId.set(v.id, v);
  }
  const missing = ids.filter((id) => !byId.has(id));
  const unknown = [...byId.keys()].filter((id) => !ids.includes(id));
  if (missing.length || unknown.length) {
    return {
      ok: false,
      problem: [missing.length && `missing criteria: ${missing.join(", ")}`, unknown.length && `unknown criteria: ${unknown.join(", ")}`].filter(Boolean).join("; "),
    };
  }
  return { ok: true, value: ids.map((id) => ({ criterionId: id, verdict: byId.get(id)!.verdict, reason: byId.get(id)!.reason })) };
}

function stripFence(s: string): string {
  // Not a regular expression: on a long run of spaces the obvious one takes minutes.
  const t = s.trim();
  if (t.length < 6 || !t.startsWith("```") || !t.endsWith("```")) return t;
  const inner = t.slice(3, -3);
  return (inner.startsWith("json") ? inner.slice(4) : inner).trim();
}
