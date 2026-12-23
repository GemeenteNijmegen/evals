# evals

evals tests how a language model behaves in conversations of several turns. Use it to compare a new model release, or a draft of a system prompt, with what you use now.

You write **scenarios**: a simulated user with a goal, and a rubric of pass/fail criteria. A **run** plays each scenario a number of times. A second model plays the user. A third model, the judge, grades each conversation. Some criteria are graded by a fixed check instead, such as "no reply is longer than 100 words". You get a scorecard, side-by-side conversations and a blind A/B review queue. The results help a person decide. They are not an automatic release gate.

The web UI is in English and Dutch. [GLOSSARY.md](GLOSSARY.md) explains the terms. [docs/DESIGN.md](docs/DESIGN.md) explains the design.

You need an LLM gateway that speaks the OpenAI chat completions format, with `GET /v1/models`. We use [LiteLLM](https://docs.litellm.ai/). Model calls cost money at your provider.

## Run it locally

You need Node.js 24 or later. `.nvmrc` names the version we use.

```sh
git clone https://github.com/GemeenteNijmegen/evals.git
cd evals
npm ci
cp .env.example .env    # set GATEWAY_BASE_URL and GATEWAY_API_KEY
npm run build:ui
npm start
```

Open http://127.0.0.1:3000. There is no login, and the app only accepts connections from your own machine.

Data is kept in `./data`. An empty store gets the example scenarios and prompts from `examples/content`.

Without `GATEWAY_BASE_URL` the app starts, and you can edit scenarios and prompts, but you cannot play conversations. With it, the app checks at startup that the gateway answers and offers your default models. It stops if not.

You can also start a run from the command line. See `npm run eval -- --help`.

## Run it on a server

Run it from source, as above, with these differences. Install with a full `npm ci`. Do not use `--omit=dev`: all packages are development dependencies, because the published package holds bundles.

1. **Turn on login.** Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `APP_URL` and `OIDC_REQUIRED_ROLE`. Any OpenID Connect provider works, such as Keycloak or Entra ID. Register `<APP_URL>/auth/callback` as the redirect URI. The role must be in the ID token; set `OIDC_ROLES_CLAIM` to where it is. With login on, the app listens on all interfaces; remove `HOST=127.0.0.1` from your `.env` if you copied the example.
2. **Use HTTPS.** The app serves plain HTTP. Put a reverse proxy with TLS in front of it, and set `APP_URL` to the public `https://` address. Login cookies only work over HTTPS.
3. **Keep the data safe.** Set `STORE` to a folder that you back up, or to an S3 or S3-compatible bucket.
4. **Run one process per store.** By default the app plays conversations itself and resumes unfinished runs when it starts. A second process on the same store would play them again.

Start it from the repository root, because the app looks for `web/` and `.env` there.

Running without login on a network is possible with `HOST=0.0.0.0` and `ALLOW_UNAUTHENTICATED=true`. Then anyone who can reach the port can use the app and spend your gateway key.

## Deploy on AWS

The app can run on AWS without costs for compute while nobody uses it: a Lambda Web Function, an S3 bucket and an SQS queue with two worker functions. The [deployment guide](docs/deploy-aws.md) describes this. You bring your own infrastructure code.

The npm package `@gemeentenijmegen/evals` holds the prebuilt Lambda bundles in `dist/aws/web`, `dist/aws/worker` and `dist/aws/dead-letter`. You don't have to build them yourself. `npm run build:aws` builds the same bundles from source. It needs `zip`.

## Configuration

All settings are environment variables. The app also reads a `.env` file in the working directory. [.env.example](.env.example) has more detail.

| Variable | Default | Meaning |
|---|---|---|
| `GATEWAY_BASE_URL` | none | Address of the LLM gateway, with or without `/v1`. |
| `GATEWAY_API_KEY` | none | Key for the gateway. |
| `GATEWAY_TIMEOUT_MS` | `120000` | Time limit for one attempt of a model call. |
| `SIMULATOR_MODEL` | none | Default model for the simulated user. |
| `JUDGE_MODEL` | none | Default model for the judge. |
| `SIMULATOR_PARAMS`, `JUDGE_PARAMS` | `{}` | Extra model parameters, as a JSON object. |
| `STORE` | `file://./data` | Where all data lives: `file://<folder>` or `s3://<bucket>/<prefix>`. |
| `STORE_ENDPOINT` | none | Address of an S3-compatible server, for `s3://`. |
| `STORE_REGION` | `AWS_REGION` | Region of the bucket, for `s3://`. |
| `QUEUE` | `in-process` | Where conversations are played: `in-process` or `sqs://<queue URL>`. |
| `CONCURRENCY` | `4` | Conversations played at the same time, for `in-process`. |
| `PORT` | `3000` | Port of the web app. |
| `HOST` | `127.0.0.1`, or `0.0.0.0` with login | Interface to listen on. |
| `ALLOW_UNAUTHENTICATED` | not set | `true` allows other machines to use the app without login. |
| `OIDC_ISSUER` | none | Turns login on. The next four variables are then required. |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | none | The client registered at your provider. |
| `APP_URL` | none | Public address of the app. |
| `OIDC_REQUIRED_ROLE` | none | Only users with this role get in. |
| `OIDC_ROLES_CLAIM` | `roles` | Path of the roles in the ID token, for example `resource_access.<client id>.roles`. |
| `OIDC_NAME_CLAIM` | `name` | Claim with the user's name. |
| `OIDC_LOGOUT` | `local` | `local` signs out of evals only. `idp` also signs out at the provider. |
| `SESSION_TTL_HOURS` | `8` | How long a login lasts. |

For `s3://` and `sqs://`, AWS credentials come from `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`, or from the container credentials of an ECS task role. EC2 instance metadata is not supported.

The Lambda Web Function entry listens on `AWS_LAMBDA_HTTP_ENDPOINT`. Lambda sets it.

## Development

```sh
npm run typecheck
npm test
npm run watch:ui    # rebuilds the UI on changes
```

Maintainers: see [docs/releasing.md](docs/releasing.md) to publish a version.

## Report a security problem

Please do not open a public issue. Use **Report a vulnerability** on the [Security tab](https://github.com/GemeenteNijmegen/evals/security) of this repository. Only the maintainers can read the report.

## Licence

[EUPL-1.2](LICENSE). Copyright Gemeente Nijmegen. The published bundles contain third-party code. Its notices are in `THIRD-PARTY-NOTICES.md` in the npm package. `npm run build:aws` generates that file, so it is not in this repository.
