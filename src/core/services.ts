import { storeFromUrl } from "../blob/from-url.ts";
import type { BlobStore } from "../blob/store.ts";
import type { AppConfig } from "./config.ts";
import { createDocCache } from "./doc-cache.ts";
import { createReviewService, type ReviewService } from "./reviews.ts";
import type { ChooseLeft } from "./review-queue.ts";
import { queueFromUrl } from "../queue/from-url.ts";
import { createUserService, type UserService } from "./users.ts";
import { createRunEngine, type RunEngine } from "./run-engine.ts";
import { createPromptStore, createScenarioStore, type PromptStore, type ScenarioStore } from "./store.ts";

export interface Services {
  /** The one blob store: content, runs, conversations and reviews. */
  blobs: BlobStore;
  /** Users; the `local` user is written by `users.ensureLocalUser()` (the identity middleware and the CLI call it). */
  users: UserService;
  scenarios: ScenarioStore;
  prompts: PromptStore;
  engine: RunEngine;
  reviews: ReviewService;
  /** How many runs played each version of a family (from the runs' snapshots); versions no run played are absent. */
  promptRunCounts(family: string): Promise<Record<string, number>>;
  /** Stops the engine (waiting for conversations in flight). */
  close(): Promise<void>;
}

/** Wires the stores and the run engine over the blob store; shared by the server and the CLI. `inProcessQueue` ignores `QUEUE` (the CLI plays its own run and waits for it). */
export function createServices(config: AppConfig, opts: { resume?: boolean; chooseLeft?: ChooseLeft; store?: BlobStore; inProcessQueue?: boolean } = {}): Services {
  const blobs = opts.store ?? storeFromUrl(config.store);
  const scenarios = createScenarioStore(blobs);
  const prompts = createPromptStore(blobs);
  const cache = createDocCache(blobs);
  const users = createUserService(blobs);
  const engine = createRunEngine({ config, store: blobs, cache, scenarios, prompts, resume: opts.resume, queue: opts.inProcessQueue ? undefined : queueFromUrl(config.queue) });
  return {
    blobs,
    users,
    scenarios,
    prompts,
    engine,
    promptRunCounts: (family) => engine.promptRunCounts(family),
    reviews: createReviewService({ store: blobs, cache, users, chooseLeft: opts.chooseLeft }),
    close: () => engine.close(),
  };
}
