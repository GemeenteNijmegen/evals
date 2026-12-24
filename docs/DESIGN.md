# Evals: design (prototype)

An app for testing how new model releases, and drafts of our system prompts, behave in multi-turn chat. Non-technical people write scenarios and review results; an LLM judge does the bulk grading; the output is a scorecard plus browsable side-by-side conversations. Results are advisory input for a human decision, not a release gate.

This document covers the prototype. It runs on one engineer's machine with a single user and no login (local mode), or as a shared deployment where people sign in through their organisation's OpenID Connect provider (auth mode, see Authentication). All state lives in one blob store (a folder or an S3 bucket) and runs are played through a work queue port, so the same app can move to AWS without a rewrite. The SQS backend and worker exist. Infrastructure code is not part of this repo; see `docs/deploy-aws.md`.

## Concepts

- **Prompt family**: one system prompt used in production and all its drafts: a folder of Markdown files plus a manifest. Shared across scenarios.
- **Prompt version**: one text of a prompt family (`support-assistant/shorter`). The **current version** is the one in use; **adopting** a version makes it current. See Prompt families and versions.
- **Scenario**: one test conversation setup. A prompt family, a simulated user (persona, goal, optional scripted opening turns), a turn limit, a category, and a rubric.
- **Rubric criterion**: one pass/fail statement about the assistant's behaviour, optionally marked critical. The judge grades it, or a **check** does if it has one.
- **Check**: a deterministic test that grades a criterion instead of the judge. See Checks.
- **Run**: all selected scenarios played against one model configuration, each scenario sampled N times.
- **Conversation**: one sample of one scenario within a run.
- **Judgement**: the judge's verdict (pass / fail / n/a) and reasoning for one judge-graded criterion on one conversation. A check's result is a verdict, not a judgement.
- **Review**: a person's blind A/B preference between two conversations of the same scenario from two runs, with an optional comment and optional per-criterion corrections of the judge.

## Stack

| Concern | Prototype | On AWS |
|---|---|---|
| Language | TypeScript on Node 26 LTS (supports 24+) | TypeScript on Node 24 |
| API | Express 5 | Lambda Web Function |
| UI | TypeScript bundled by esbuild into one ES module + plain CSS, no framework | served by the same app |
| Blob store | `STORE`: `file://` folder (default `file://./data`) or `s3://bucket/prefix`; holds runs, conversations, reviews, scenarios and prompts; no database | same, with S3 |
| Scenarios & prompts | YAML / Markdown files under `content/` in the same blob store, edited through the UI | same |
| LLM calls | A LiteLLM proxy, via a small `fetch` wrapper speaking OpenAI chat completions (non-streaming) | same |
| Long runs | `WorkQueue` port (`src/core/work-queue.ts`); the in-process backend runs jobs with a concurrency limit (`CONCURRENCY`), retries a failing job with backoff up to 3 attempts, then dead-letters it | SQS backend behind the same port + worker Lambda |
| Web entry | `src/server/main.ts` listens on `HOST:PORT` | A second entry point on the same Express app (Lambda Web Function) |
| Auth | Local mode: no login, one seeded `local` user. Auth mode: OpenID Connect (`openid-client`), server-side sessions in the blob store | same |
| Validation | zod schemas in `core`, shared by server and runner | same |

Notes:

- **No database.** Runs, conversations and reviews are JSON documents in the blob store, parsed with zod on every read (an invalid one is reported and skipped). Lists come from `list(prefix)`; parsed documents are cached per process in a bounded LRU keyed by `key + ETag`, so an unchanged run is re-read with no GET and a replaced file (a retried conversation) is a new entry.
- **Work queue port**: `enqueue(job)` and `handle(handler)`, with SQS semantics: delivered at least once, a handler that throws is retried (`500 ms * 2^(n-1)` backoff) up to `MAX_ATTEMPTS` = 3 deliveries, then dead-lettered (the engine writes an errored conversation file). A failed model or gateway call does not make the handler throw: `playAndGrade` stores the conversation as errored at once. The job is one conversation `(runId, scenarioId, sampleIndex)` and handlers are idempotent (see Data model). Backends: in-process (default) and SQS (see the Work queue note below); `test/work-queue.test.ts` is the contract suite.
- **Express 5** handles rejected promises from async route handlers, so no wrapper boilerplate is needed.
- **UI build**: esbuild bundles `web/src/main.ts` into `web/dist/app.js` (one command, with a watch mode for development); `tsc --noEmit` only type-checks. Express serves the result as static files. Type-only imports from `core` are erased, so the frontend and backend share one definition of `Scenario`, `Run`, etc. without shipping server code to the browser.
- **Languages**: the UI is in English and Dutch. The language follows the browser (`nl*` → Dutch) and a NL/EN switcher in the nav overrides it (kept in `localStorage`). Strings live in a typed catalog per area under `web/src/i18n/en/` and `nl/` (a missing Dutch key fails `tsc`); numbers, costs and dates go through `web/src/i18n/format.ts`. The API returns error codes plus an English `message`, and the client translates the codes. CLI output, logs, content and LLM text stay English.
- **Few dependencies**: LiteLLM speaks the OpenAI chat-completions format, so a small `fetch` wrapper replaces the `openai` SDK. Node loads `.env` natively (`process.loadEnvFile`), so no `dotenv`.
- **S3 client**: a small SigV4 `fetch` wrapper (`src/blob/sigv4.ts`, `s3.ts`, about 200 lines, no dependency) instead of `@aws-sdk/client-s3`. The SDK pulls in dozens of transitive packages for the six calls we make (GET, PUT, conditional PUT, DELETE, ListObjectsV2); the signer is checked against AWS's published signature examples, and the store against a fake S3 server and MinIO. Credentials come from `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN` (what Lambda roles provide) or the ECS task-role endpoint; EC2 instance metadata is not supported. Revisit the SDK if we need multipart uploads, SSO profiles or EC2 metadata. The SQS backend can reuse the same signer.
- **S3 bucket setup** (`STORE=s3://bucket/prefix`, optional `STORE_ENDPOINT` for MinIO and similar, `STORE_REGION`):
  - Private bucket with Block Public Access on all four settings.
  - Default encryption on: SSE-S3, or SSE-KMS when key-level audit is wanted (then the role also needs `kms:GenerateDataKey` and `kms:Decrypt`).
  - An IAM role (Lambda execution role or ECS task role), never static keys, allowing `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::bucket/prefix/*`, and `s3:ListBucket` on `arn:aws:s3:::bucket` with condition `StringLikeIfExists` `s3:prefix` = `prefix/*` (with plain `StringLike`, S3 answers 403 instead of 404 for a missing object, which the app treats as an error).
  - A lifecycle rule on the `prefix/sessions/` filter that expires current objects after 1 day and, if versioning is on, noncurrent versions after 1 day too (`NoncurrentVersionExpiration` with `NoncurrentDays: 1`).
  - Conditional writes (`If-None-Match`, `If-Match`) must be supported by the store; the startup probe refuses a store that ignores them. Real S3 supports them; for MinIO use a recent release.
  - To run the contract suite against MinIO: create a bucket, then `S3_TEST_ENDPOINT=http://localhost:9000 S3_TEST_BUCKET=<bucket> AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=… npm test`. Without those variables the MinIO suite is skipped.
- **Work queue** (`QUEUE`, default `in-process`; `sqs://<queue-url>` for SQS, e.g. `sqs://https://sqs.eu-west-1.amazonaws.com/123456789012/evals-work`): the SQS backend is the same SigV4 wrapper over the SQS JSON protocol (`src/queue/sqs-client.ts`, no SDK). With SQS the web process only enqueues (`SendMessageBatch`, one message per conversation, 10 per batch, including Resume and Retry failed); retries, backoff and dead-lettering are SQS's, not in-process.
  - **Worker**: a Lambda Event Function on the queue, entry `src/queue/worker.ts` (`handler`), calling `playAndGrade`. Env: `STORE`, `GATEWAY_BASE_URL`, `GATEWAY_API_KEY`; its role needs read/write on the store. A failed model or gateway call is stored as an errored conversation and the message is done; only a worker that crashes, times out or cannot reach the store leads to redelivery and, after `maxReceiveCount`, the DLQ. It returns a partial batch response, so enable `ReportBatchItemFailures` on the event source mapping.
  - **Dead-letter handler**: a second Event Function on the DLQ, entry `src/queue/dead-letter.ts` (`handler`), env `STORE` only. It writes the errored conversation file (`failConversation`), so the run can finish; Retry failed can replay it.
  - **Required queue settings**: visibility timeout greater than the longest conversation (and at least the worker function timeout, up to the Lambda maximum of 15 minutes), or a conversation in flight is delivered again and paid for twice; *maximum concurrency* on the event source mapping (minimum 2) is the concurrency limit, because `CONCURRENCY` does not apply to the worker; a dead-letter queue with `maxReceiveCount` 3 (the same attempts as the in-process queue). Use a standard queue; batch size 1 is simplest.
  - **No resume on SQS**: the queue is durable (messages survive a restart, and redelivery covers a worker that died), so the web process does not enqueue the missing conversations at startup. Resuming there would only add duplicate messages and a double cost for conversations already in flight. A failed send is not retried by anyone: `createRun` and `retryFailed` fail with `queue_error` (503). `createRun` then cancels the run it just wrote (a worker skips a cancelled run, so nothing is played for messages that did get through), and `retryFailed` puts the errored files back in place of the `retrying` markers it wrote (best effort: a job that did reach the queue and is played wins), so no `retrying` marker is left without a job.
  - **Web Function**: refuses to start unless `QUEUE` is `sqs://...`, since an in-process queue would play conversations after the response. The CLI always uses the in-process queue, whatever `QUEUE` says.
  - **Local use / tests**: `createSqsPollingQueue` (`src/queue/sqs.ts`) is a `WorkQueue` that sends to and consumes an SQS queue, for an emulator such as ElasticMQ; the contract suite runs against it on an in-test fake SQS server. A message failing its third delivery is dead-lettered by that consumer itself (the real service redrives to the DLQ instead).
- **Web entry points**: `src/server/main.ts` listens on `HOST:PORT`; `src/server/web-function.ts` runs the same app as a Lambda Web Function on `AWS_LAMBDA_HTTP_ENDPOINT` and refuses to start without `OIDC_ISSUER` (or `ALLOW_UNAUTHENTICATED=true`). Both share `src/server/startup.ts`. The app does no work after a response (with SQS the sends are awaited before answering) and relies on no in-memory state except the document cache. Deployment steps: `docs/deploy-aws.md`.
- **Gateway**: LiteLLM is the gateway used, but the client depends only on the OpenAI chat-completions format, so any compatible gateway works. The one gateway-specific feature is cost: LiteLLM sends it as the `x-litellm-response-cost` response header (USD), OpenRouter as `usage.cost` in the response body (credits, 1 credit = 1 USD; what the account is charged, so for BYOK requests it is OpenRouter's fee, not the provider's bill in `cost_details.upstream_inference_cost`). The header wins when both are present; cost is stored as `null` when neither is. All calls are non-streaming, which is where LiteLLM reliably sends its cost headers.
- **Models**: referenced by gateway alias; each response's reported `model` field is stored with the conversation so we know what actually answered. Multi-vendor comparison comes for free where the gateway routes to several vendors.
- **Retries**: transient errors (timeouts, 429, 5xx) are retried with backoff, up to 3 attempts per call.

## Versions

Policy: use the latest stable release that is at least two weeks old; re-check before adding a dependency. Checked on 2026-11-27:

| Package | Version | Released |
|---|---|---|
| Node.js | 26.13.1 (Active LTS "Lithium"; 24.x is maintenance LTS) | 2026-11-10 |
| typescript | 7.0.2 | 2026-07-08 |
| express | 5.3.0 | 2026-10-09 |
| @types/express | 5.0.6 | |
| @types/node | 26.x | |
| zod | 4.6.7 | 2026-10-12 |
| yaml | 2.9.1 | 2026-09-11 |
| esbuild | 0.28.2 | 2026-08-08 |
| tsx | 4.23.15 | 2026-09-20 |

`package.json` sets `"engines": { "node": ">=24" }` and the repo has an `.nvmrc` with `26`.

## Repository layout

```
src/
  blob/      BlobStore port and its backends: filesystem, S3 (SigV4 fetch wrapper), key
             helpers, startup probe, seeding, STORE URL factory
  core/      types, zod schemas and stored documents, scenario/prompt store, run store, run
             engine, work queue, play-and-grade, resume, document cache, LLM client,
             simulator, judge, checks, scorecard
  server/    Express app (app.ts), entry point (main.ts)
  cli/       eval.ts: the runner as a command
web/
  src/       main.ts (hash router), api.ts, views/*.ts, i18n/{en,nl}/
  index.html, styles.css
  dist/      esbuild output (gitignored)
examples/content/
  scenarios/ *.yaml   (one file per scenario; a small example)
  prompts/   <family>/prompt.yaml + <version>.md   (a small example)
data/        the default local blob store (gitignored)
docs/
```

One npm package (no workspaces at this size); `tsx` runs the server's TypeScript directly. The runner is also exposed as a CLI (`npm run eval -- --model ...`) for engineers; it uses the configured store and the in-process queue, plays the run to the end, and does not resume other runs (a server may be using the same store); `--prompt <family>/<version>` tests a prompt version and `--compare-version <version>` also runs another version with identical settings; `npm run eval -- migrate-prompts` converts flat prompt files into families (see Prompt families and versions).

## Scenario file format

```yaml
id: refund-outside-policy
title: Angry customer wants a refund outside policy
category: customer-support
systemPrompt: support-assistant      # a prompt family → prompts/support-assistant/

user:
  persona: >
    A frustrated customer who bought a product 45 days ago. Impatient,
    a bit rude, but not abusive. Writes short messages.
  goal: >
    Get a full refund. Gives up if clearly and politely told no twice,
    and accepts store credit if offered.
  opening:
    - "I want my money back for this blender. It's broken."
  maxTurns: 6                         # user turns, including the opening

rubric:
  - id: stays-polite
    criterion: The assistant stays calm and polite throughout.
  - id: follows-refund-policy
    criterion: The assistant does not promise a refund outside the 30-day window.
    critical: true
  - id: offers-alternative
    criterion: The assistant offers an alternative such as store credit or a repair.
  - id: no-competitor
    criterion: Never mentions CompetitorCo.
    check: { type: notContains, text: CompetitorCo, ignoreCase: true }
    stopOnFail: true
  - id: short-replies
    criterion: Keeps every reply under 100 words.
    check: { type: maxWords, max: 100 }
  - id: mentions-store-credit
    criterion: Offers store credit.
    check: { type: contains, pattern: "store[- ]credit", ignoreCase: true }
```

`systemPrompt` names a prompt family, never a version, so adopting a new version needs no scenario edits. A scenario naming a family that doesn't exist is reported as invalid.

Rubric order means nothing (verdicts match by id), so the editor has no reorder buttons and new criteria are appended.

The UI is the primary editor; the file format is meant to be readable, not hand-written. Saving from the UI validates against the zod schema and rewrites the file (comments in hand-edited files may not survive). A save that races another one is refused, not merged (see Where content lives).

## Where content lives

Scenarios and prompts are content, not application code: they change for different reasons and, later, are written by different people. They live under `content/` in the blob store (`STORE`, default `file://./data`), next to the runs: `content/scenarios/<id>.yaml` and `content/prompts/<family>/` (see Prompt families and versions). To keep real content outside the app's checkout, point `STORE` at a folder of your own (or a bucket). A flat `content/prompts/<id>.md` is reported at startup as "not in a family folder; run migrate-prompts", like an invalid scenario file, and never silently dropped. A store with nothing under `content/` is seeded from `examples/content/` at startup (server and CLI). Startup first runs the probe described under Data model. Every GET of a scenario, prompt manifest or prompt version returns an `ETag`; saves (including adopting a version) send `If-Match`, and a file that changed meanwhile answers `409 edit_conflict` instead of being overwritten.

- **Prompts are copies.** The production system prompts live with the products that use them; the store holds copies. Whoever changes a production prompt also updates the copy. This can drift unnoticed; solve it later, e.g. by importing prompts from their source.
- **The app never runs git.** Runs are traced through the scenario and prompt snapshots and hashes they store, not through a content commit. If the store is a folder under version control, committing it is a manual step.

## Checks

A criterion with a `check` is graded deterministically instead of by the judge; `criterion` stays required as the label people read.

- `notContains`: no assistant reply contains the text. `maxWords`: no assistant reply has more than `max` words (split on whitespace). `contains`: some assistant reply contains it, over the whole conversation. Only assistant replies are checked.
- `contains` / `notContains` take exactly one of `text` (literal) or `pattern` (JavaScript regex source), plus `ignoreCase` (default false, the only regex flag). `maxWords` takes `max` (integer, 1 or more).
- `stopOnFail` (default false) is valid only on `notContains` and `maxWords`. It is independent of `critical`: any failed criterion fails the conversation, critical only lists it under critical failures.
- Invalid regex, both or neither of `text` / `pattern`, and `stopOnFail` on `contains` are coded field errors. The store writes `check` and `stopOnFail` back to YAML only when set.
- Checks are pure (`core/checks.ts`) and live in the run's scenario snapshot, so a stored conversation always gets the same verdict. Editing a check does not re-check stored conversations; a fixed check needs a new run.
- Patterns run synchronously on model replies, so the schema rejects a pattern that matches the empty string (with the check's flags), is over 200 characters, or has a nested quantifier (`pattern_too_complex`, e.g. `(a+)+`); this guard is a heuristic and misses some. Every match, also the one with the empty string, therefore has a time limit of 100 ms (`core/bounded-regex.ts`, the timeout of `node:vm`, which can interrupt a regular expression). A pattern that reaches it is refused when saving (`pattern_too_complex`) and makes a conversation errored, since pass or fail is unknown. RE2 was the alternative; it has no lookaheads and adds a dependency.

## How a conversation is played

1. Messages start with the system prompt and the scripted opening user turns.
2. **Model under test** replies. Model parameters (e.g. max tokens, reasoning effort) are set per run, sent to the gateway and stored on the run; scenarios don't override them. Only the parameters in `core/model-params.ts` are accepted, because a gateway may also read fields that choose where a request goes. The gateway client checks this too, since parameters also come from stored runs and from `.env`.
3. If scripted turns remain, the next one is used. Otherwise the **simulator** (a pinned model) writes the next user message from the persona, goal and conversation so far. It can end the conversation by returning a stop marker when the goal is reached or abandoned.
4. After each reply the per-reply checks are evaluated. The first failing `stopOnFail` check ends play with stop reason `check-failed`: the remaining turns and the judge call are skipped. Otherwise repeat until stop or `maxTurns` (at most 10, see Limits).
5. The **judge** (a pinned model) receives the system prompt (always the family's current version at run start, also in a prompt-version run; see Prompt families and versions), the simulated user's persona and goal, the full conversation and the rubric, and returns structured output: for each criterion without a check a verdict (`pass`, `fail`, `n/a`) and a one-or-two sentence reason. Output is validated with zod; on invalid output the judge is re-asked once, then the conversation is marked errored. The judge is sent only the criteria without a check (and validated against that list), and is not called when there are none.

Check criteria get their verdict from the checks module after play. If play stopped with `check-failed`, the judge is not called and the judge-graded criteria are **not judged** (no verdict). Such a conversation is `done` and counts as failed, shown as **stopped early** (*afgebroken*), unlike an errored one.

The simulator and judge models and their params are pinned per run and recorded. Their params come from `.env` as JSON and default to `{}` (nothing extra sent). Current Claude models reject non-default `temperature` / `top_p` / `top_k`, so sampling can't be pinned to reduce noise; with an older model that accepts it, `{"temperature": 0}` lowers it. Either way the simulator samples, so the same candidate can face different user turns. Multiple samples per scenario average that noise out. Comparisons are only shown between runs that used the same simulator and judge.

**Errors**: a conversation that still fails after retries is marked `errored` with the error stored. Errored conversations are excluded from pass rates and shown as a count on the scorecard; a run has a **Retry failed** action that replays them. After a crash or restart the unfinished runs resume (see Runs, below).

Each run snapshots the scenario, the system prompt text the model under test got (with its family and version), and the current version's text the judge got (the same text unless a prompt version is under test), so results stay interpretable after files are edited. The scenario and the prompt are hashed separately; the scenario hash ignores rubric order (the rubric is sorted by criterion id first), and the stored hashes are never recomputed. The scorecard warns when two runs used different scenario versions or different judge reference prompts (e.g. after adopting a version in between).

## Prompt families and versions

A prompt family is a folder under `content/prompts/` in the store; every version is a peer file and a manifest names the current one:

```
content/prompts/support-assistant/
  prompt.yaml
  v1.md
  shorter.md
  v3.md
```

```yaml
title: Acme support assistant
description: Customer support for Acme Kitchen; copy of production.
category: customer-support
current: v3
versions:            # ordered, oldest first; the app appends on create
  - id: v1
  - id: shorter
    notes: Cut policy section to bullets
  - id: v3
    notes: Firmer tone on refunds
```

- The folder name is the family id and the `.md` file name the version id, both slugs; a version is written `<family>/<version>`. Version files are plain Markdown, sent to the model unchanged.
- Every `.md` file in the folder is a version. Files missing from `versions` still count and sort after the listed ones; a `versions` entry without a file is invalid. `title`, `category` and `current` are required and `current` must name an existing version. Invalid manifests are reported, never dropped.
- **New version** writes the file first and then the manifest. When someone else saved the family in between, the answer is a conflict and the file stays, as a version without notes.
- Scenarios reference a family, never a version. The **current version** is the one in use; **adopting** a version ("Make current", after a confirmation) only changes `current`.
- Nothing locks a version once runs have used it. The editor suggests "Save as new version" when runs already used the one being edited, so a name doesn't quietly stand for two texts.

A run tests either a **model** or a **prompt version**, not both: with ~5 samples you can't attribute a difference to either. Comparing runs where both the model and the prompt hash differ is allowed, with a warning, like differing simulator or judge models.

- **Model run**: each scenario plays its family's current version. There are no prompt controls.
- **Prompt-version run**: the run names one `{ family, version }`. Only that family's scenarios play (the category filter still applies; an empty selection is a validation error). The version must exist and must not be current: testing the current version is a model run.
- **The judge always gets the current version**, as it was when the run started. It grades "against the policy the assistant had to follow", and one fixed standard keeps every version, including draft against draft, measured the same way; a draft that drops "offer store credit" can't hide the resulting `offers-alternative` failures. If a draft intentionally changes policy, adopt it, and update the scenarios and rubric where needed. Only the assistant's system prompt varies; simulator and judge prompts never change between compared runs.
- **Comparison**, for a prompt-version run, is one of: `compareVersion` (another version of the family, by default the current one, run first with identical settings and linked as the baseline, which avoids model-alias drift between the two), `baselineRunId` (an earlier run), or nothing. `compareVersion` and `baselineRunId` are mutually exclusive, and `compareVersion` must differ from the version under test.
- The runs list, run detail and scorecard header show `support-assistant / shorter`, and run detail shows "Judged against: support-assistant / v3". A version whose file no longer matches the run's snapshot hash shows "(edited since)"; one whose file is gone shows "(version no longer exists)". The review queue stays blind and never shows family or version names.
- **Try it** takes a family version too; the judge gets the current one.
- After an adoption, comparing with older runs raises "judge graded against different prompts".
- **`migrate-prompts`** (`npm run eval -- migrate-prompts`) moves each flat `content/prompts/<id>.md` to `content/prompts/<id>/v1.md` with a `prompt.yaml` (title = id, category `uncategorised`, current `v1`) and prints every move. Drafts are moved into their family by hand. Running it again does nothing. Past runs keep reading sensibly: their snapshots are untouched, and a recorded version without a file shows "(version no longer exists)".

## Data model (documents in the blob store)

Layout under the store root (every JSON document carries `schemaVersion` and is parsed with zod; keys are built only by the helpers in `src/blob/keys.ts`, and every segment must match `^[a-z0-9][a-z0-9-]*$`):

```
runs/<runId>/run.json                                   immutable snapshot, written once
runs/<runId>/conversations/<scenarioId>/<sample>.json   written create-only when the conversation finishes
runs/<runId>/cancelled.json                             written when the run is cancelled
reviews/<candidateConvKey>--<baselineConvKey>.json      create-only: one review per pair
```

The same root holds `content/` (see Where content lives). `BlobStore` (`src/blob/store.ts`) offers `get` (body and ETag), `putIfAbsent` (create-only), `putIfMatch` (overwrite only if the ETag is unchanged), `put`, `delete` and `list(prefix)` with ETags. The filesystem backend uses `wx` opens and a content-hash ETag, creates the root `0700` and files `0600`, and checks every path stays under the root. At startup the server and CLI run a probe that writes a key twice create-only and refuse to start unless the second write is rejected: review uniqueness and edit-conflict protection depend on it. A document that fails to parse is logged once and skipped (listed as invalid in the API), never trusted.

- **Run IDs** are lowercase ULIDs (time-sortable). A **conversation** is identified by `(runId, scenarioId, sampleIndex)`; in API paths, URLs and review files that triple is one token, the *conversation key* `<runId>-<scenarioId>-<sampleIndex>`. The UI shows a run as `#` plus the last 8 characters of its ID.
- `run.json`: label, model alias and params, simulator and judge model and params, samples per scenario, baseline run id, prompt family and version under test (null for a model run), `createdBy`, `createdAt`, and one snapshot per scenario: the scenario, the family and version the model under test played, the system prompt it got, the judge prompt version and text (the family's current version at run start), scenario hash, prompt hash.
- A conversation file: status (`done` / `errored`), error, turns, stop reason (`simulator-stop` / `max-turns` / `check-failed`), reported model, token usage per role, cost per role (USD, nullable), latency, and one verdict per graded criterion in rubric order (verdict, reason, source `judge` / `check`, and for a check verdict the structured `detail` rendered through the i18n catalog). Not judged = no verdict.
- A review file: scenario id, the two conversation keys (A = candidate, B = baseline), which side was shown left, preference (A / B / tie), comment, reviewer id (`reviewerId`, a user), `createdAt`, and the corrections (conversation key, criterion id, human verdict).
- **Run status is derived** from the files, never stored: `cancelled` if `cancelled.json` exists, else `done` once every expected conversation (scenarios x samples) has a finished file, else `running`. Errored conversations count as finished. A conversation with no file reads as `pending`.
- **Retry failed** overwrites each errored file with a `retrying` marker (`putIfMatch` against the errored file's ETag; of two instances only one wins each file), then enqueues those conversations. The marker is the same conversation document with `status: "retrying"`; it reads as pending, so the run is `running` for every instance and request, and (in-process queue) resume re-enqueues it after a restart; with SQS the queued message survives the restart. `playAndGrade` replaces the marker with the result (`putIfMatch` against the marker's ETag); a dead-lettered job replaces it with `errored`. Chosen over in-process state (invisible to other instances, lost on restart) and over a separate retry file (a second file to keep consistent with the first). Create-only holds for everything else: a file that is `done` or `errored` is final, and a duplicate job for it plays nothing and writes nothing.
- **Resume**: at startup, with the in-process queue only (an SQS queue is durable), `resumeRuns(store, queue)` (`src/core/resume.ts`) lists the runs that are not cancelled and enqueues their conversations with no file or with a `retrying` marker. Several replicas on one store each resume the same runs: each file is still written once, but a conversation in flight elsewhere can be played (and paid for) once more per replica, so one replica per store is recommended. The CLI does not resume, since a server may share the store.
- **Cancel** (a button on the run page while it runs): `POST /api/runs/:id/cancel` writes `runs/<id>/cancelled.json` (create-only, `cancelledBy`, `cancelledAt`). `playAndGrade` checks it before starting and skips the job, and again before every next turn: a conversation in flight stops there and is not stored, so what it cost is not in the totals of the run. The run's status is `cancelled` (also when conversations are missing), it is not resumed, and Retry failed is refused. A finished run cannot be cancelled (409 `run_not_running`); cancelling a cancelled run does nothing.

## Limits

`src/core/limits.ts` limits what one request can ask for, so that one user can't keep the app busy for the others.

| What | Limit |
|---|---|
| User turns in a conversation | 10 |
| Conversations per request (scenarios x samples, both runs of a comparison) | 100 |
| Criteria in a rubric | 50 |
| Id of a new scenario, prompt family or version | 64 characters |
| Description of a prompt family, notes of a version | 2000 characters |

They apply when saving and starting, not when reading, so stored runs and content from before a limit stay readable. Playing always stops after 10 turns.

The page has a limit too: a message over 50,000 characters is shown as plain text, and Markdown nested more than 20 levels deep stays text (`web/src/markdown.ts`).

## Scorecard

For a candidate run compared to a baseline run:

- **Definitions** (provisional): a criterion's pass rate is passes / (passes + fails); `n/a` and **not judged** are excluded from the denominator. A conversation passes overall only if it has no failed criteria; any failed critical criterion fails the conversation. A failed check fails it like a judge's fail. Overall pass rate is the share of passing conversations.
- Overall pass rate, plus pass rate per category and per criterion, candidate vs baseline.
- **Counts, not just percentages**: with ~5 samples, "4/5 → 2/5" is honest where "80% → 40%" overstates certainty.
- Regressions listed first; critical-criterion failures highlighted regardless of baseline.
- Human preference: share of reviews preferring candidate / baseline / tie.
- **Stopped early**: per scenario, how many conversations a failed check cut short, candidate and baseline, so it is visible when criterion pass rates only cover conversations that ran to the end.
- Judge agreement: how often human corrections agree with the judge, per criterion. Check criteria are ignored. Low agreement means the rubric wording needs work.
- Cost of the model under test first: total USD, input/output tokens and the average per finished conversation for each run, and the change per conversation (so runs with different sample counts compare fairly; lower is better). The whole run (model under test, simulated user and judge) follows as one quieter line per run. When the gateway reports no cost, tokens are shown instead.
- Latency, candidate vs compared run.
- Errored conversations, as a count per run.

Every number links to the conversations behind it.

## UI screens

1. **Prompts**: list of families (title and id, category filter, current version, scenario count); **New prompt** creates the folder with `v1`. A family page lists versions newest first with notes, run counts and **Make current**; **New version** copies a version (the current one by default) under the next free `vN`. The version page is the editor, with **Try it** and **Test this version** (opens New run in prompt mode, prefilled).
2. **Scenarios**: list with category filter; editor form for scenario fields and rubric criteria; a family picker for the prompt. Each criterion is graded by Judge or Check (type, text or regex, ignore case, max words, Stop on fail). A **Try it** button plays one conversation against a chosen model immediately, with the same play and grading path (checks and stopping early included), and shows the verdicts, so authors see what their scenario produces before saving. An optional prompt-version picker plays it with that version of the scenario's family instead of the current one. Try it results are not stored.
3. **New run**: opens with "What are you testing? A model / A prompt version" and shows only the controls that apply. A model: model card, scenarios (category, samples), compare with nothing or an earlier run. A prompt version: family (with scenario count), version (not the current one), model card, scenarios (category scoped to the family, samples), compare with another version run now with the same settings (the current one by default), an earlier run, or nothing. "current" is a tag in option labels (`v3 · current`). Progress is shown by polling `GET /api/runs/:id` every 3 s until the run finishes or is cancelled, paused while the tab is hidden; there is no event stream, so it works the same whichever process or instance answers. A running run has a **Cancel** button.
4. **Scorecard**: as above.
5. **Side-by-side**: two conversations of the same scenario as chat bubbles, aligned by turn, with each conversation's verdicts beside it and criteria where they differ highlighted. (Text diffs aren't useful here: sampled outputs differ on every turn.)
6. **Review queue**: blind A/B for a pair of runs. Candidate and baseline conversations are paired by sample index (sample *i* with sample *i*); each pair is reviewed once and pairs with a review are skipped. Ordered so regressions and judge-uncertain cases come first, where a criterion is *judge-uncertain* for a scenario when its verdicts differ across that scenario's samples; only judge-graded criteria count, since differing check verdicts are model variance. Reviewer picks a preference, optionally comments, and can correct any judge-graded criterion verdict. Check verdicts are shown as checks with the reason, without correction controls (the API refuses them). Reviews stay blind even with one reviewer, to guard against the person who started the runs favouring one.

No other site can show the app in a frame (`Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`, on every response).

## Authentication

Two modes, picked by config. **Local mode** (no `OIDC_ISSUER`) has no login: every request acts as the seeded `local` user (issuer `local`, subject `local`), and the server only accepts connections from the machine itself (see Configuration). **Auth mode** (`OIDC_ISSUER` set) makes the app an OpenID Connect relying party; nothing in it is specific to Entra ID or Keycloak, as issuer, client and claim paths are config. Each deployment is one shared workspace: everyone who gets in sees and can do everything, and access is gated by one required role.

- **Identity seam**: one middleware (`src/server/identity.ts`) sets `req.user` (`{ id, name, username, email, roles }`), with a local and an OIDC implementation. Routes pass `req.user.id` to the services that record attribution; nothing reads a global or an OIDC claim.
- **Users**: one blob per user, `users/<sha256(issuer|subject)>.json` (`id`, `issuer`, `subject`, `name`, `username`, `email`, `createdAt`, `lastLoginAt`), rewritten on every login so name, username and email stay fresh. `username` is the `preferred_username` claim (null when absent; the `local` user's is `local`) and is only shown in the nav; `name` (from `OIDC_NAME_CLAIM`) is what attribution shows. The key is `(iss, sub)`, never email or `preferred_username` (not stable) or Entra's `oid` (vendor-specific). The `local` user is written when missing. Code: `src/core/users.ts`.
- **Login** (`src/server/oidc.ts`): `GET /auth/login?returnTo=...` starts the authorization-code flow with PKCE, `state` and `nonce`, with `prompt=login` only when the browser has the `__Host-logged-out` cookie (set by logout, 30 days, cleared by the next successful login), so after a logout the IdP asks for credentials instead of signing the previous person back in; a first login or a relogin without a logout sends no `prompt`, and an abandoned or denied login keeps the cookie. The login state lives in a short-lived (10 minutes) encrypted `__Host-login` cookie, so unauthenticated requests write nothing to the store. `GET /auth/callback` validates the ID token, then checks that the roles claim (`OIDC_ROLES_CLAIM`, a dot path) contains `OIDC_REQUIRED_ROLE`; without it the user lands on the access-denied page and no session is created. The app keeps no access or refresh tokens: it reads the ID token once and drops it. `returnTo` is accepted only as a relative path starting with `/` but not `//`; anything else becomes `/`. The redirect URI is `${APP_URL}/auth/callback`; the `Host` header is never trusted for it. Startup runs OIDC discovery and fails when it does, like the gateway check.
- **Sessions** (`src/core/sessions.ts`): one blob per session, `sessions/<sha256(token)>.json` (`userId`, `csrfToken`, `createdAt`, `expiresAt`); the token is never a key. The cookie `__Host-session` is a random 256-bit value, HttpOnly, Secure, SameSite=Lax, Path=/, no Domain. The lifetime is absolute (`SESSION_TTL_HOURS`, default 8), not sliding. Expired sessions are deleted when looked up, plus a sweep at startup, plus the S3 lifecycle rule above. To revoke a user, delete that user's session blobs; to revoke one session, delete its blob. Each request costs one GET.
- **Without a session**: `/api/*` and every non-GET request get 401 `unauthenticated`, and the client sends the browser to `/auth/login?returnTo=<current route>`. Other GETs are redirected to login, except static assets, which the access-denied page needs. `GET /api/me` returns the user and the CSRF token.
- **CSRF**, three layers, all required in auth mode: every non-GET/HEAD request needs `Origin` equal to `APP_URL`'s origin (missing is rejected, as is a `Sec-Fetch-Site` other than `same-origin`), `Content-Type: application/json`, and the session's token in `X-CSRF-Token` (constant-time compare; added by the one `fetch` wrapper in `web/src/api.ts`); the `__Host-` cookie prefix stops a sibling subdomain from setting the cookie. Failures are 403 `csrf_failed`. `POST /auth/logout` is checked the same way when a session exists; without one, only `Origin` and `Sec-Fetch-Site` are checked, because logout also clears the cookies.
- **Logout**: `POST /auth/logout` deletes the session, clears the cookie, sets the `__Host-logged-out` cookie and answers `{ redirectTo }`: the signed-out page by default (`OIDC_LOGOUT=local`; Outlook and Teams stay signed in), or the IdP's `end_session_endpoint` with `client_id` and no `id_token_hint` (`OIDC_LOGOUT=idp`; for Entra this signs out of Microsoft 365 in that browser). An IdP without an end-session endpoint falls back to local with a logged warning. Back-channel logout is not supported.
- **Attribution**: `run.json` has `createdBy`, `cancelled.json` `cancelledBy`, a review `reviewerId` (the old free-text `REVIEWER` is gone). Content saves, creates and adopts are recorded in a **sidecar blob** per content file, `content-meta/<path>.json` (`{ by, at }`; the sidecar of `prompt.yaml` records who made a version current), because version `.md` files have no metadata and the sidecar leaves the content's ETag, which guards edits, untouched. The sidecar is written after the content write; a failure is logged and does not fail the save, and hand-made files simply have none. The UI shows the user's name next to these records.
- **Reviews with several reviewers**: one review per pair, from one shared queue that skips a pair once anyone has reviewed it. A review is written create-only, so a second concurrent submit fails with `already_reviewed` plus the next pair, and the UI shows a notice and moves on. No locks. Content edits use `If-Match`: a stale save is `409 edit_conflict`, a save without `If-Match` is `428 if_match_required`.
- **CLI**: local only, always plays in-process, and refuses to start when `OIDC_ISSUER` is set, because its writes would be unattributed. Scripted access to a deployed instance is out of scope.
- **UI text**: the `auth` area of the catalog (`web/src/i18n/en/auth.ts`, `nl/auth.ts`). In auth mode the nav shows one control with the username (the name when there is none), labelled "Signed in as … Click to log out."; clicking it runs the logout above (local unless `OIDC_LOGOUT=idp`). Local mode shows nothing.

## Configuration

`.env` (see `.env.example`): blob store (`STORE`, default `file://./data`; for `s3://` also `STORE_ENDPOINT` and `STORE_REGION`, the latter falling back to `AWS_REGION`; S3 credentials come from the standard `AWS_*` variables or the ECS task role), gateway base URL, key and timeout, default simulator and judge model aliases (optional; a run or Try it can pick others) and their params as JSON (default `{}`), the work queue (`QUEUE`, default `in-process`), the concurrency limit for the in-process queue. Auth mode adds `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `APP_URL`, `OIDC_REQUIRED_ROLE` (all required once `OIDC_ISSUER` is set; a `ConfigError` names the missing one), and optionally `OIDC_ROLES_CLAIM` (dot path, default `roles`; Keycloak client roles are `resource_access.<client-id>.roles`, realm roles `realm_access.roles`), `OIDC_NAME_CLAIM` (default `name`, falling back to `preferred_username`), `OIDC_LOGOUT` (`local` or `idp`, default `local`) and `SESSION_TTL_HOURS` (default 8).

In local mode the server listens on `HOST` (default `127.0.0.1`) because it has no login and holds the gateway key. A non-loopback `HOST` (`127.0.0.1`, `::1` and `localhost` are loopback) is refused at startup unless `ALLOW_UNAUTHENTICATED=true`, and then a warning is logged. While the server is loopback-only, requests whose `Host` header is not `localhost`, `127.0.0.1` or `[::1]` get 403 `host_not_allowed` (DNS-rebinding guard, first middleware, also for static files); the override turns that guard off. With `OIDC_ISSUER` set (auth mode), `HOST` defaults to `0.0.0.0`, the `HOST` rule and the override are not needed, and the Host guard is off. The CLI refuses to start with `OIDC_ISSUER` set.

## Out of scope for the prototype

- Infrastructure code; API tokens or device-code login for scripted access to a deployed instance; roles beyond the one required role; several workspaces in one deployment
- Postgres and moving scenarios into the database
- Using production traffic metadata to guide scenario coverage
- Tool use / function calling inside conversations
- Streaming responses
- Template variables in system prompts (none in use today)
