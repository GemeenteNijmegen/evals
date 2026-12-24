# Glossary

The words this project uses. Use them as defined here, in code, UI and docs. The Dutch UI uses the NL term given for each; code identifiers stay English.

## Prompts

- **Prompt family** (NL: *promptfamilie*): one system prompt and all its drafts. A folder `content/prompts/<family>/` in the store with a `prompt.yaml` manifest (title, description, category, current version) and one Markdown file per version. Scenarios reference a family.
- **Prompt version** (NL: *promptversie*): one text of a prompt family, a `<version>.md` file (`v1`, `shorter`). Written `<family>/<version>`, e.g. `support-assistant/shorter`.
- **Current version** (NL: *huidige versie*): the version the manifest names as `current`. It is the version in use: model runs play it and the judge grades against it.
- **Adopt** (NL: *huidig maken*): make a version the current version ("Make current" in the UI). Nothing is copied; only `current` in the manifest changes.

## Evaluation

- **Scenario** (NL: *scenario*): one test conversation setup: a prompt family, a simulated user, a turn limit, a category and a rubric.
- **Rubric criterion** (NL: *criterium*): one pass/fail statement about the assistant's behaviour, optionally critical. Graded by the judge, or by a check if it has one. Rubric order means nothing.
- **Check** (NL: *controle*): a deterministic test that grades a criterion instead of the judge: `notContains` / `maxWords` per assistant reply, `contains` over the whole conversation. Its result is a verdict, not a judgement.
- **Stop on fail** (NL: *Afbreken bij fout*): a flag on a per-reply check that ends the conversation at the first failing reply.
- **Run** (NL: *run*): selected scenarios played against one model configuration, each sampled N times. Tests either a model or a prompt version. Its status is derived from the stored files: `running`, `done` or `cancelled`.
- **Cancelled** (NL: *geannuleerd*): a run someone stopped with Cancel. No new conversations start, and those in flight stop before their next turn. Finished ones are kept. A cancelled run is not resumed and cannot be retried.
- **Model under test** (player; NL: *getest model*): the model whose replies are being evaluated.
- **Simulated user** (simulator; NL: *gesimuleerde gebruiker*): the pinned model that writes the user's turns from the persona and goal.
- **Judge** (NL: *beoordelaar*): the pinned model that grades each conversation against the rubric.
- **Conversation** (NL: *gesprek*): one sample of one scenario within a run.
- **Judgement** (NL: *oordeel*): the judge's verdict (pass / fail / n/a) and reason for one judge-graded criterion on one conversation. A check's result is a verdict too, but not a judgement.
- **Stopped early** (NL: *afgebroken*): a conversation a failed stop-on-fail check cut short. It is finished and scored (status `done`, stop reason `check-failed`), not an error, unlike *mislukt*.
- **Not judged** (NL: *niet beoordeeld*): a criterion with no verdict because the conversation stopped early. Excluded from pass rates, unlike `n/a`, which is a verdict.
- **Baseline** (NL: *referentierun*): the earlier run a run is compared against. In the UI: "compared run" (EN), *referentierun* (NL); the run being judged is the "candidate" (NL: *kandidaat*).
- **Comparison run** (NL: *vergelijkingsrun*): the run started alongside a prompt-version run (`--compare-version`) with identical settings, and linked as its baseline. Both runs carry the same label; the UI tells them apart by version ("Explain policy first · v1").
- **Review** (NL: *review*): a person's blind A/B preference between two conversations of the same scenario, with optional corrections of the judge.
- **User** (NL: *gebruiker*): a person who acts in the app, identified by issuer and subject; runs, cancellations and reviews record the user id. Local mode has one seeded user, `local`.
- **Scorecard** (NL: *scorecard*): a run's results, compared with its baseline.

## Labels

Values stay English in data and code; only their UI labels are translated.

| Value | NL label |
|---|---|
| status `pending` / `running` / `done` / `errored` / `cancelled` | wachtend / bezig / klaar / mislukt / geannuleerd |
| verdict `pass` / `fail` / `n/a` | geslaagd / niet geslaagd / n.v.t. |
| critical (criterion) | kritiek |
| stopped early / not judged | afgebroken / niet beoordeeld |
| check badge / stop on fail | controle / Afbreken bij fout |
| sign in / access denied | inloggen / geen toegang |
| log out / signed out | uitloggen / uitgelogd |
| unknown user (a user whose record is gone) | onbekende gebruiker |
| "Play a conversation" (Try it heading) / "Try it" (button) | Een gesprek spelen / Proberen |

## Retired terms

| Retired | Say instead |
|---|---|
| prompt variant | prompt version (a draft is a version that is not current) |
| original (prompt) | current version |
| baseline run with the original prompt, "Run with baseline" | comparison run (`compareVersion`) |
| replace a prompt | test a prompt version |
