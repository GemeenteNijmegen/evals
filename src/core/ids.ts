import { randomBytes } from "node:crypto";
import { SLUG_SOURCE } from "../blob/keys.ts";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lowercase: valid in a store key segment

let lastTime = -1;
let lastRandom = 0n;

/**
 * A new run ID: a lowercase ULID (48-bit millisecond time, 80 random bits, Crockford base32). Time-sortable, and
 * monotonic within this process, so runs created in the same millisecond still sort in creation order.
 */
export function newRunId(at?: number): string {
  let now = at ?? Date.now();
  let random: bigint;
  if (at === undefined && now <= lastTime) {
    now = lastTime;
    random = lastRandom + 1n;
  } else {
    random = BigInt(`0x${randomBytes(10).toString("hex")}`);
  }
  if (at === undefined) {
    lastTime = now;
    lastRandom = random;
  }
  let head = "";
  let t = BigInt(now);
  for (let i = 0; i < 10; i++, t >>= 5n) head = ALPHABET[Number(t & 31n)]! + head;
  let r = random & ((1n << 80n) - 1n);
  let tail = "";
  for (let i = 0; i < 16; i++, r >>= 5n) tail = ALPHABET[Number(r & 31n)]! + tail;
  return head + tail;
}

/** The identity of a conversation: which run, which scenario, which sample. */
export interface ConversationRef {
  runId: string;
  scenarioId: string;
  sampleIndex: number;
}

/**
 * A conversation's key as a single URL- and store-safe token: `<runId>-<scenarioId>-<sampleIndex>`. The run ID has a
 * fixed length and the sample index is the digits after the last dash, so the key parses back unambiguously.
 */
export const conversationKey = (r: ConversationRef): string => `${r.runId}-${r.scenarioId}-${r.sampleIndex}`;

export function parseConversationKey(key: unknown): ConversationRef | null {
  const m = typeof key === "string" ? new RegExp(`^([0-9a-hjkmnp-tv-z]{26})-(${SLUG_SOURCE})-(\\d+)$`).exec(key) : null;
  return m ? { runId: m[1]!, scenarioId: m[2]!, sampleIndex: Number(m[3]) } : null;
}
