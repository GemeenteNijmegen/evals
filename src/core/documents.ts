/**
 * The JSON documents the app keeps in the blob store: `runs/<id>/run.json`, one file per conversation and one per
 * review. Store files can be edited outside the app, so every read parses with these schemas; a document that does
 * not parse is reported and skipped, never trusted. Each carries `schemaVersion`.
 */
import { z } from "zod";
import { scenarioSchema } from "./schema.ts";

export const SCHEMA_VERSION = 1;

const runId = z.string().regex(/^[0-9a-hjkmnp-tv-z]{26}$/);
const params = z.record(z.string(), z.unknown());
const verdict = z.enum(["pass", "fail", "n/a"]);
const usage = z.strictObject({ promptTokens: z.number(), completionTokens: z.number(), totalTokens: z.number() });
const roleUsage = z.strictObject({ calls: z.number(), ...usage.shape });

/** `runs/<runId>/run.json`: the immutable snapshot a run plays from. Written once. */
export const runDocSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: runId,
  label: z.string(),
  model: z.string(),
  modelParams: params,
  simulator: z.strictObject({ model: z.string(), params }),
  judge: z.strictObject({ model: z.string(), params }),
  samplesPerScenario: z.number().int().min(1),
  /** The run this one is compared against by default. */
  baselineRunId: runId.nullable(),
  /** The prompt version under test; null unless the run tests one (a model run spans families). */
  prompt: z.strictObject({ family: z.string(), version: z.string() }).nullable(),
  scenarios: z.array(
    z.strictObject({
      scenarioId: z.string(),
      scenario: scenarioSchema,
      /** The family and version the model under test played in this scenario ("" when the family was missing). */
      promptFamily: z.string(),
      promptVersion: z.string(),
      /** The family version the judge graded against: its current version when the run started. */
      judgePromptVersion: z.string(),
      /** What the model under test got (the text of `promptVersion`). */
      systemPrompt: z.string(),
      /** What the judge got. */
      judgeSystemPrompt: z.string(),
      /** sha256 of the scenario JSON (hash.ts `scenarioHash`). */
      scenarioHash: z.string(),
      /** sha256 of `systemPrompt`. */
      promptHash: z.string(),
    }),
  ).min(1),
  createdBy: z.string(),
  createdAt: z.string(),
});
export type RunDoc = z.infer<typeof runDocSchema>;

/** `runs/<runId>/conversations/<scenarioId>/<sample>.json`, written create-only when the conversation finishes. */
export const conversationDocSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  runId,
  scenarioId: z.string(),
  sampleIndex: z.number().int().min(0),
  /** `retrying` is the marker Retry failed overwrites an errored file with: the conversation is pending again. */
  status: z.enum(["done", "errored", "retrying"]),
  error: z.string().nullable(),
  turns: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), content: z.string() })),
  stopReason: z.string().nullable(),
  reportedModel: z.string().nullable(),
  usage: z.strictObject({ underTest: roleUsage, simulator: roleUsage, judge: roleUsage }).nullable(),
  cost: z.strictObject({ underTest: z.number().nullable(), simulator: z.number().nullable(), judge: z.number().nullable() }),
  latencyMs: z.number().nullable(),
  /** One verdict per graded criterion, in rubric order. */
  judgements: z.array(
    z.strictObject({
      criterionId: z.string(),
      verdict,
      reason: z.string(),
      source: z.enum(["judge", "check"]),
      detail: z.looseObject({ type: z.string() }).nullable(),
    }),
  ),
  finishedAt: z.string(),
});
export type ConversationDoc = z.infer<typeof conversationDocSchema>;

/** `runs/<runId>/cancelled.json`: present = the run is cancelled. Written create-only. */
export const cancelledDocSchema = z.strictObject({ schemaVersion: z.literal(SCHEMA_VERSION), cancelledBy: z.string(), cancelledAt: z.string() });
export type CancelledDoc = z.infer<typeof cancelledDocSchema>;

/** A conversation as a review refers to it: its key (`conversationKey`). */
const conversationKeyField = z.string().regex(/^[0-9a-hjkmnp-tv-z]{26}-[a-z0-9][a-z0-9-]*-\d+$/);

/** `reviews/<candidateConvKey>--<baselineConvKey>.json`, written create-only: one review per pair. */
export const reviewDocSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  scenarioId: z.string(),
  /** A = the candidate conversation, B = the baseline conversation. */
  candidateConversationId: conversationKeyField,
  baselineConversationId: conversationKeyField,
  /** Which of the two was shown on the left. */
  leftSide: z.enum(["A", "B"]),
  preference: z.enum(["A", "B", "tie"]),
  comment: z.string().nullable(),
  /** Id of the user who wrote the review (`users/<id>.json`). */
  reviewerId: z.string(),
  createdAt: z.string(),
  corrections: z.array(z.strictObject({ conversationId: conversationKeyField, criterionId: z.string(), humanVerdict: verdict })),
});
export type ReviewDoc = z.infer<typeof reviewDocSchema>;

/** `users/<sha256(issuer|subject)>.json`: one blob per person; `id` is that hash. */
export const userDocSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  id: z.string(),
  issuer: z.string(),
  subject: z.string(),
  name: z.string(),
  /** The `preferred_username` claim at the last login; null when the IdP sent none (blobs written before it existed read as null). */
  username: z.string().nullable().default(null),
  email: z.string().nullable(),
  createdAt: z.string(),
  lastLoginAt: z.string(),
});
export type UserDoc = z.infer<typeof userDocSchema>;

/** `sessions/<sha256(token)>.json`: one blob per login; the cookie's token itself is never a key. */
export const sessionDocSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  userId: z.string(),
  csrfToken: z.string(),
  createdAt: z.string(),
  /** Absolute end of the session (no sliding). */
  expiresAt: z.string(),
});
export type SessionDoc = z.infer<typeof sessionDocSchema>;
