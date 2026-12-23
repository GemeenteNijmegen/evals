# UI rules

Read this before adding or changing a screen in `web/`. The visual reference is the in-app page **`#/ui`** (`web/src/views/ui-preview.ts`). It renders every component in its decided state, under the same headings as this file. Copy from it. When a rule here changes, update the preview in the same commit.

The test behind every rule: **each visual element and each piece of text must help the person orient, see a state, or act.** If it doesn't, leave it out. These rules came from a review against a list of common LLM-generated UI smells.

## Cards and sections

- **Do:** give a form with several titled groups a card per group (`card()`), with the actions right under the last card and no divider (the scenario editor, New run). A long form without cards floats; the cards show what belongs together and what the button saves.
- **Do:** use a card to separate panels that sit side by side or compete for attention: run settings next to run progress, the verdict controls on the review page, Try it under the scenario form.
- **Do:** structure a read-only page or a form with one group with headings (`h2`), spacing (`.section`) and the divider line above the actions (`.form-actions`), as on the prompt version editor.
- **Do:** put fields side by side in a `.field-row`; it lines up their controls even when their help texts differ in length.
- **Do:** separate repeated items in a list (rubric criteria, opening turns) with divider lines.
- **Don't:** wrap a whole form in one card, use a card without a heading or legend, put a card inside a card, or box each item of a list.
- **Don't:** add coloured edge stripes or tabs to a box (a thick left border on a verdict, callout or table row). The colour goes on the state's label or tints the whole box. Highlight a box by tinting it; don't wrap it in a second box or ring.
- **Don't:** label dividers ("Turn 3 ———"). A divider is a plain line; a number only screen readers need goes in `.visually-hidden`.

## Case

- **Do:** use sentence case everywhere, including table headers (semibold, muted, on the grey header band), stat tile labels (small, muted), verdict labels ("pass"), chat speaker names and turn separators.
- **Don't:** use small uppercase letter-spaced labels ("CRITERION 1", "SIMULATED USER", "PROGRESS"), or any `text-transform: uppercase`.

## Monospace

- **Do:** use monospace (`<code>` or `.mono`) only for values someone types or pastes elsewhere: model ids, JSON parameters, regex patterns, prompt text and the inputs for them.
- **Don't:** use it for dates, names, counts, version names, or "nothing".

## Names, not IDs

- **Do:** name things by their human-readable name: run label, scenario title, criterion text, prompt family title. Version names like `v3` are names.
- **Do:** keep IDs (run IDs, scenario slugs, criterion IDs, conversation keys) in URLs only. The one place an ID is shown is its own read-only field in an editor.
- **Do:** where no name exists, show meaningful data, such as date and model.
- **Don't:** show `#a1b2c3` run IDs, slugs under titles, criterion IDs in summaries, or user-id hashes ("Unknown user" instead).

## Relevance

For each item on a screen, ask: **does the person need this here, to decide or act?**

- **Delete** an item that repeats another on the same screen: a status word next to its status badge, a version in the title and in the settings, "Answered by" when it equals the requested model.
- **Move** an item that's correct but only sometimes needed to the one place it's needed: a link, a `<details>`, or a detail page. Show conditional facts only when they differ: "Judged against" when it isn't the played prompt.
- **Delete outright** only what no screen needs.
- **Don't:** add hint text that repeats its control or the heading above it.

## Badges

- **Do:** use badges only for states worth noticing: `pending`, `running`, `errored`, `cancelled`, "stopped early", critical, check, a failure count. `statusBadge("done")` renders plain muted text.
- **Do:** in a list or table, show a run's prompt version and comparison as plain muted lines under its name (`.cell-sub`), one fact per line. A pill in every row is noise; the version badge belongs on single-run headers such as the scorecard.
- **Do:** animate only work in progress. The `running` dot pulses, and the pulse stops under reduced motion.
- **Don't:** use a green badge for the normal end state, use "live"/"active"/"verified" decorations, or add pulsing dots on things that aren't working right now.

## Copy

- **Do:** write literal, plain sentences about the person's task, in the catalog (`web/src/i18n/en/` + `nl/`, see `AGENTS.md`). Name buttons with a verb and object ("Start run", "Retry failed (3)").
- **Do:** name a form field in an error by its label ("Criterion 3, text or pattern: …").
- **Don't:** explain the server's setup (`.env`, queues, internals) to someone who can't change it. Don't show internal field paths (`rubric.2.check.pattern`), and don't write marketing words (seamless, powerful, effortless).
- **Don't:** use emoji, a decorative logo tile, gradients, or a second accent colour. The palette is neutral greys plus one blue accent and the pass/fail/warn colours.

## Components

Use the helpers in `web/src/dom.ts` (`pageHeader`, `field`, `badge`, `statusBadge`, `card`, `emptyState`, `spinner`, `tableWrap`) and the renderers in `web/src/views/conversation.ts` and `side-by-side.ts`. Don't style a one-off copy. `#/ui` shows each of them.
