# Agents

## Agent skills

### Issue tracker

GitHub issues are for bugs and requests that may be public. Specs, tickets and working notes are internal: keep them out of this repo and out of GitHub issues. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### UI text

UI text goes in the catalog under `web/src/i18n/en/` + `nl/` (same area file in both); never hardcode it in views. Dutch terms come from `GLOSSARY.md`, style from the note in `web/src/i18n/nl/index.ts`. `test/i18n.test.ts` fails on hardcoded text.

### UI design

Before building or changing a screen, read `docs/agents/ui.md` (cards, case, monospace, names not IDs, relevance, badges, copy) and copy components from the in-app reference page `#/ui`.
