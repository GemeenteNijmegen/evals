const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;
/**
 * Lowercase words joined by single dashes: no `--`, no leading or trailing dash. Scenario ids and the conversation keys
 * built from them are slugs, so `--` never occurs inside one and can separate two of them (`reviews/<key>--<key>.json`),
 * and a conversation key's trailing `-<digits>` splits off unambiguously.
 */
export const SLUG_SOURCE = "[a-z0-9]+(?:-[a-z0-9]+)*";
const SLUG = new RegExp(`^${SLUG_SOURCE}$`);

function seg(value: string): string {
  if (typeof value !== "string" || !SEGMENT.test(value)) throw new Error(`Invalid key segment: ${JSON.stringify(value)}`);
  return value;
}

function slug(value: string): string {
  if (typeof value !== "string" || !SLUG.test(value)) throw new Error(`Invalid key slug: ${JSON.stringify(value)}`);
  return value;
}

function sample(n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid sample index: ${n}`);
  return String(n);
}

/** The only way to build a store key. Every segment must match ^[a-z0-9][a-z0-9-]*$; scenario ids and the two halves of a review key must also be slugs (see SLUG_SOURCE). */
export const keys = {
  scenario: (id: string) => `content/scenarios/${slug(id)}.yaml`,
  promptMeta: (family: string) => `content/prompts/${seg(family)}/prompt.yaml`,
  promptVersion: (family: string, version: string) => `content/prompts/${seg(family)}/${seg(version)}.md`,
  /** The attribution sidecar of a content file (`content/<path>` -> `content-meta/<path>.json`). */
  contentMeta: (contentKey: string) => {
    if (!contentKey.startsWith("content/")) throw new Error(`Not a content key: ${JSON.stringify(contentKey)}`);
    return `content-meta/${contentKey.slice("content/".length)}.json`;
  },
  run: (runId: string) => `runs/${seg(runId)}/run.json`,
  runCancelled: (runId: string) => `runs/${seg(runId)}/cancelled.json`,
  conversation: (runId: string, scenarioId: string, sampleIndex: number) =>
    `runs/${seg(runId)}/conversations/${slug(scenarioId)}/${sample(sampleIndex)}.json`,
  review: (candidate: string, baseline: string) => `reviews/${slug(candidate)}--${slug(baseline)}.json`,
  user: (hash: string) => `users/${seg(hash)}.json`,
  session: (hash: string) => `sessions/${seg(hash)}.json`,
  probe: (id: string) => `probe/${seg(id)}.json`,

  scenariosPrefix: () => "content/scenarios/",
  promptsPrefix: () => "content/prompts/",
  runsPrefix: () => "runs/",
  runPrefix: (runId: string) => `runs/${seg(runId)}/`,
  conversationsPrefix: (runId: string) => `runs/${seg(runId)}/conversations/`,
  reviewsPrefix: () => "reviews/",
  probePrefix: () => "probe/",
};
