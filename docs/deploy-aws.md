# Deploying on AWS

This guide runs the app on AWS without compute costs while nobody uses it:

- a Lambda **Web Function** for the web app,
- an S3 bucket for the data,
- an SQS queue with a **worker** function and a **dead-letter** function that play the conversations,
- optionally CloudFront, for your own domain name.

It does not include infrastructure code. Use the tool you prefer. The variables are described under Configuration in the [README](https://github.com/GemeenteNijmegen/evals#configuration).

The facts about AWS come from the AWS documentation in December 2026. Statements marked **not verified** are not in that documentation, so check them in your first deployment.

## Facts this relies on

About [Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html):

- The app must listen within **10 seconds** of starting. Lambda sets `AWS_LAMBDA_HTTP_ENDPOINT` to the `host:port` to listen on.
- A new revision can show as `Active` while the app does not start. Test with a real request after each deploy.
- The request timeout is 3 to 900 seconds. The default is 30.
- One environment serves several requests at once (at most 1 to 128, default 64).
- With no traffic there are no environments. `maxEnvironments` is an optional upper limit; its lowest value is 2.
- Work after the response is not guaranteed.
- They run on arm64 only, with Node.js 24 or 26.
- An endpoint has no custom domain name. For your own domain, put CloudFront in front of it.

Check which regions offer Web Functions. At launch eu-west-1 was the only one in the EU. Use one region for the bucket, the queues and the functions. Check that your data may be stored there, and where your gateway sends model traffic.

## What the app needs at startup

The web app does all of this before it listens, so it all counts towards the 10 seconds:

- with login: reads the configuration of your OpenID Connect provider;
- with a gateway: calls `GET /v1/models` and checks that `SIMULATOR_MODEL` and `JUDGE_MODEL` are offered;
- checks that the bucket supports conditional writes, and fills an empty store with the examples.

If one of these fails, the app stops and logs why.

The web app also refuses to start:

- without login (`OIDC_ISSUER`), unless `ALLOW_UNAUTHENTICATED=true`. Without both, anyone with the address could use the app and spend your gateway key.
- without `QUEUE=sqs://...`. It may not play conversations after the response.

## 1. Get the bundles

The npm package `@gemeentenijmegen/evals` holds the three bundles, unzipped:

| Folder | Contents |
|---|---|
| `dist/aws/web` | the app (`dist/web/index.mjs`), the UI (`web/`) and the example content (`examples/`) |
| `dist/aws/worker` | `index.mjs` |
| `dist/aws/dead-letter` | `index.mjs` |

To upload one, zip the contents of its folder, so that the folder itself is the root of the zip.

Or build them from source. This needs `zip`, but no AWS access:

```sh
npm ci
npm run build:aws
```

It writes the same folders, and `web.zip`, `worker.zip` and `dead-letter.zip` in `dist/aws`.

## 2. S3 bucket

- Block all public access.
- Encrypt it (SSE-S3 or SSE-KMS).
- Allow HTTPS requests only.
- Recommended: turn on versioning, so you can restore overwritten and deleted objects. Expire old versions after some time, for example 90 days.
- Add a lifecycle rule that removes objects under `<prefix>/sessions/` after 1 day, old versions too. If you set `SESSION_TTL_HOURS` above 24, keep them longer.

Choose a prefix, for example `evals`. Then `STORE` is `s3://<bucket>/<prefix>`.

## 3. Queues

1. A standard queue for the dead letters, for example `evals-work-dlq`.
2. A standard queue for the work, for example `evals-work`, with:
   - a redrive policy to the dead-letter queue, with `maxReceiveCount` 3;
   - a visibility timeout longer than the worker's timeout, for example 16 minutes.

A shorter visibility timeout delivers a conversation again while it is still being played, and you pay for it twice. A long one means that a conversation whose worker crashed, timed out or could not reach the store is tried again only after that time.

`QUEUE` is `sqs://` followed by the queue URL, for example `sqs://https://sqs.eu-west-1.amazonaws.com/123456789012/evals-work`.

## 4. Worker and dead-letter functions

Both are ordinary Lambda functions (Event Functions): Node.js 24, arm64, handler `index.handler`.

| | Worker | Dead-letter |
|---|---|---|
| Bundle | `dist/aws/worker` | `dist/aws/dead-letter` |
| Trigger | the work queue | the dead-letter queue |
| Timeout | 900 seconds | 30 seconds |
| Variables | `STORE`, `GATEWAY_BASE_URL`, `GATEWAY_API_KEY` | `STORE` |

On the worker's trigger:

- batch size 1;
- turn on `ReportBatchItemFailures`;
- set *maximum concurrency* (at least 2). This limits how many conversations are played at once. `CONCURRENCY` does not apply here.

On the dead-letter queue's trigger: batch size 1. This function marks the conversation as errored, so the run can finish and **Retry failed** can play it again.

A failed model or gateway call does not put a message back on the queue. The worker tries the call up to 3 times if the error is temporary, then stores the conversation as errored, and **Retry failed** can play it again. A message is delivered again only if the worker crashes, times out or cannot reach the store. After three deliveries it goes to the dead-letter queue.

A conversation that takes longer than 15 minutes always fails. It is tried three times, and you pay for each.

The gateway must be reachable from Lambda.

## 5. The Web Function

Upload `dist/aws/web` as a zip file. Then set:

| Setting | Value |
|---|---|
| Runtime | `nodejs24.x` |
| Entry file | variable `AWS_LAMBDA_NODEJS_ENTRYPOINT=dist/web/index.mjs` (the default is `index.js`) |
| Authentication type | application-managed: the app does the login |
| `maxEnvironments` | 2, to limit costs |
| Request timeout | see [Try it](#try-it-and-request-timeouts) |

| Variable | Value |
|---|---|
| `STORE` | `s3://<bucket>/<prefix>` |
| `STORE_REGION` | the bucket's region |
| `QUEUE` | `sqs://<queue URL>` |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `APP_URL`, `OIDC_REQUIRED_ROLE` | the login; add `OIDC_ROLES_CLAIM` if the roles are not in `roles` |
| `GATEWAY_BASE_URL`, `GATEWAY_API_KEY` | the gateway |
| `SIMULATOR_MODEL`, `JUDGE_MODEL` | optional default models |

Do not set `AWS_LAMBDA_HTTP_ENDPOINT` or `AWS_REGION`. Lambda reserves them.

`APP_URL` is the address people use: your CloudFront domain, or the endpoint address. The redirect URI at your provider is `<APP_URL>/auth/callback`. Without CloudFront you only know the endpoint address after you create the function, so set `APP_URL` in a second revision.

**Not verified:**

- The bundle is an ES module (`.mjs`). AWS does not say whether that works as an entry file.
- The app serves `./web` relative to the working directory. AWS does not say what the working directory is.

If one of these is a problem, add a CommonJS `index.js` at the root of the zip and leave `AWS_LAMBDA_NODEJS_ENTRYPOINT` unset:

```js
process.chdir(__dirname);
import("./dist/web/index.mjs").catch((e) => {
  console.error(e);
  process.exit(1);
});
```

### Secrets

The app reads `GATEWAY_API_KEY` and `OIDC_CLIENT_SECRET` from environment variables only. Anyone who may read the function's configuration can see those. AWS advises to keep secrets in Secrets Manager or Parameter Store instead. To do that, use your own entry file that reads them, sets the variables and then imports the bundle. Do this within the 10 seconds. The same goes for the worker.

## 6. Permissions

Give each function its own role, limited to this bucket, prefix and queue. Don't use access keys.

All three need CloudWatch Logs, and:

- `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on `arn:aws:s3:::<bucket>/<prefix>/*`;
- `s3:ListBucket` on `arn:aws:s3:::<bucket>`, with the condition `StringLikeIfExists` on `s3:prefix`: `<prefix>/*`. Don't use plain `StringLike`: S3 then answers 403 instead of 404 when a file doesn't exist, and the app stops on that;
- `kms:GenerateDataKey` and `kms:Decrypt` on the key, if the bucket uses SSE-KMS.

And for the queues:

- **Web Function:** `sqs:SendMessage` on the work queue.
- **Worker:** `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:GetQueueAttributes` on the work queue.
- **Dead-letter:** the same three on the dead-letter queue.

## 7. Your own domain with CloudFront

Create a distribution with the endpoint's address as an HTTPS origin, your certificate (from us-east-1) and your domain name.

- **Do not forward the viewer's `Host` header.** Lambda routes on it and answers 404 otherwise. Use the managed origin request policy `AllViewerExceptHostHeader`.
- Turn caching off.
- Allow all HTTP methods.
- Redirect HTTP to HTTPS.
- Set the origin response timeout to 120 seconds.

Then set `APP_URL` to your domain name.

The endpoint address stays public. It asks for the same login.

## Try it and request timeouts

Most requests are short. Starting a run only saves it and puts messages on the queue.

**Try it** is different. It plays and judges a whole conversation in one web request, which can take minutes.

- Behind CloudFront the limit is **120 seconds**, the most CloudFront allows without a quota increase. A longer Try it ends in an error. The model calls go on and you pay for them. Runs are not affected.
- Set the Web Function's request timeout just above that, for example 130 seconds.
- Without CloudFront, the request timeout is the limit, at most 900 seconds.

## 8. Monitoring

Useful alarms:

| What | Metric |
|---|---|
| 5xx responses from the web app | `HTTPResponseStatusClass5XX` in namespace `AWS/Lambda/Web`, with dimensions `FunctionName` and `EndpointName`, statistic Sum. The metric has no data when there are no errors, so treat missing data as not breaching. |
| Conversations the worker could not finish in three deliveries | invocations of the dead-letter function (it empties the queue at once, so the queue depth says little) |
| Broken dead-letter function | its errors |
| Broken worker | its errors: timeouts, crashes and failed starts. A job the worker returns to the queue itself, for example because it cannot reach the store, does not count. It logs `conversation job <message id> failed`. |

A gateway outage during a run triggers none of these alarms: the worker stores the conversations as errored and succeeds. You see them in the app, as errored conversations of the run. The 5xx alarm only fires if someone uses the web app during the outage.

Set a retention period on the log groups.

## 9. Check the deployment

1. Open the app. You are sent to your provider to sign in. The first request takes longer, because the app starts.
2. Sign in without the required role: you see "Access denied". With the role you see the app. Note how long the start took, from the logs.
3. Start a run and close the tab. Open it later: the run went on.
4. Start a run and cancel it. It shows as cancelled, and no new conversations start.
5. Break the gateway key on the worker and start a run. The conversations show as errored at once, without redelivery. Restore the key and use **Retry failed**.
6. Check the dead-letter queue: temporarily set the worker's timeout to 3 seconds and start a small run. Every attempt times out. There are three, a visibility timeout apart, so with 16 minutes this takes more than half an hour. Then the conversations show as errored. Restore the timeout and use **Retry failed**.
7. Use the app again after some hours. **Not verified:** the app reads the role's credentials once when it starts, if they come from environment variables. If S3 calls fail after a while, look here first.
8. After two days without use, check the bill and that no environments run.

## Try the web entry locally

```sh
npm run build:ui
STORE=file://./data ALLOW_UNAUTHENTICATED=true AWS_LAMBDA_HTTP_ENDPOINT=127.0.0.1:8080 \
  QUEUE=sqs://http://localhost:9324/000000000000/evals-work npx tsx src/server/web-function.ts
```

This serves the app on http://127.0.0.1:8080. Starting a run also needs a queue at that address, such as ElasticMQ.

To check the built bundle instead, run `npm run build:aws`. Then run `node dist/web/index.mjs` in `dist/aws/web` with the same variables, and `STORE` set to a folder outside it.
