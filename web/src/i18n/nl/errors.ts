import type { ErrorCode, ErrorParams, Subject } from "../../../../src/core/errors.ts";
import type { Messages } from "../en/index.ts";

const str = (v: ErrorParams[string] | undefined): string => (v === undefined ? "" : String(v));

const subjects = {
  scenario: "Scenario",
  prompt: "Promptfamilie",
  version: "Promptversie",
  run: "Run",
  candidate: "Kandidaat-run",
  baseline: "Referentierun",
  conversation: "Gesprek",
  pair: "Paar",
  route: "Pagina",
} satisfies Record<Subject, string>;

export const errors = {
  /** What a `not_found` / `already_exists` is about. */
  subjects,

  codes: {
    // whole-request errors
    bad_request: () => "Het verzoek is ongeldig.",
    invalid_body: () => "De inhoud van het verzoek is ongeldig.",
    not_found: (p) => `${subjects[p.what as Subject] ?? "Item"} niet gevonden.`,
    already_exists: (p) => `${subjects[p.what as Subject] ?? "Item"} bestaat al.`,
    run_running: () => "De run is nog bezig.",
    run_has_no_failures: () => "De run heeft geen mislukte gesprekken.",
    run_cancelled: () => "De run is geannuleerd.",
    run_not_running: () => "De run is al afgerond.",
    already_reviewed: () => "Dit paar is al gereviewd.",
    edit_conflict: () => "Dit is intussen door iemand anders gewijzigd. Laad de pagina opnieuw en pas het nogmaals aan.",
    same_run: () => "Kandidaat en referentierun moeten verschillende runs zijn.",
    incomparable_runs: (p) =>
      `Deze runs zijn niet vergelijkbaar: ${[
        p.simulator !== undefined && `het model van de gesimuleerde gebruiker verschilt (${str(p.simulator)})`,
        p.judge !== undefined && `het model van de beoordelaar verschilt (${str(p.judge)})`,
      ]
        .filter(Boolean)
        .join("; ")}.`,
    different_scenarios: (p) => `Deze gesprekken horen bij verschillende scenario's (${str(p.a)} en ${str(p.b)}).`,
    gateway_error: (p) => `De gateway gaf een fout: ${str(p.detail)}`,
    config_error: (p) => `Configuratieprobleem: ${str(p.detail)}`,
    host_not_allowed: () => "Dit adres is niet toegestaan. Open de app via http://localhost.",
    queue_error: (p) => `De werkwachtrij is niet beschikbaar, dus er is niets gestart: ${str(p.detail)}`,
    if_match_required: () => "Opslaan heeft de versie nodig die je hebt geladen. Laad de pagina opnieuw en pas het nogmaals aan.",
    unauthenticated: () => "Je bent uitgelogd. Je wordt opnieuw ingelogd...",
    csrf_failed: () => "Je verzoek is om veiligheidsredenen geweigerd. Laad de pagina opnieuw en probeer het nogmaals.",
    internal_error: () => "Er ging iets mis op de server.",

    // field errors
    required: () => "is verplicht",
    too_small: (p) => (p.origin === "array" ? `heeft er minstens ${str(p.min)} nodig` : p.origin === "string" ? `moet minstens ${str(p.min)} tekens hebben` : `moet minstens ${str(p.min)} zijn`),
    too_big: (p) => (p.origin === "array" ? `mag er hooguit ${str(p.max)} hebben` : p.origin === "string" ? `mag hooguit ${str(p.max)} tekens hebben` : `mag hooguit ${str(p.max)} zijn`),
    invalid_type: (p) =>
      ({ string: "moet tekst zijn", number: "moet een getal zijn", object: "moet een JSON-object zijn", array: "moet een lijst zijn" })[str(p.expected)] ?? "heeft het verkeerde type",
    invalid_value: (p) => (p.min !== undefined && p.max !== undefined ? `moet een geheel getal van ${str(p.min)} tot ${str(p.max)} zijn` : "is geen geldige waarde"),
    invalid_slug: () => "mag alleen kleine letters, cijfers en streepjes bevatten",
    duplicate_version_id: (p) => `dubbele versie-id "${str(p.id)}"`,
    duplicate_criterion_id: (p) => `dubbele criterium-id "${str(p.id)}"`,
    too_many_opening_turns: (p) => `heeft meer openingsbeurten dan het maximum aantal beurten (${str(p.max)})`,
    check_text_or_pattern: () => "moet precies één van tekst of patroon hebben",
    invalid_pattern: () => "is geen geldige reguliere expressie",
    pattern_matches_empty: () => "mag niet op een lege tekst passen (het zou bij elk antwoord passen)",
    pattern_too_complex: (p) => `is te complex: maak het eenvoudiger, met hooguit ${p.max} tekens en geen kwantor binnen een groep met kwantor`,
    unknown_params: (p) => `heeft onbekende parameters: ${p.names}. Je kunt ${p.allowed} gebruiken`,
    too_many_conversations: (p) => `zou ${p.count} gesprekken spelen. Het maximum is ${p.max}: gebruik minder samples of kies een categorie`,
    stop_on_fail_needs_per_reply_check: () => "kan alleen bij een controle die tekst uitsluit of woorden beperkt",
    id_immutable: () => "kan niet worden gewijzigd",
    unknown_prompt_family: (p) => `promptfamilie "${str(p.family)}" bestaat niet`,
    unknown_version: (p) => (p.family === undefined ? `versie "${str(p.version)}" bestaat niet` : `versie "${str(p.version)}" bestaat niet in promptfamilie "${str(p.family)}"`),
    unknown_run: () => "run bestaat niet",
    unknown_criterion: () => "is geen beoordeeld criterium van dat gesprek",
    current_version: (p) => `versie "${str(p.version)}" is de huidige versie; de geteste versie moet anders zijn`,
    no_scenarios: (p) =>
      p.family !== undefined
        ? `geen scenario's${p.category !== undefined ? ` in categorie "${str(p.category)}"` : ""} gebruiken promptfamilie "${str(p.family)}"`
        : p.category !== undefined
          ? `geen scenario's in categorie "${str(p.category)}"`
          : "er zijn geen scenario's om te draaien",
    role_model_missing: (p) => `kies een model voor de ${p.role === "judge" ? "beoordelaar" : "gesimuleerde gebruiker"}`,
    compare_version_without_prompt: () => "alleen geldig samen met een promptversie",
    compare_version_with_baseline: () => "kan niet worden gecombineerd met een referentierun",
    compare_version_same: () => "moet verschillen van de geteste versie",
    duplicate_correction: () => "dubbele correctie",
    check_verdict_not_correctable: () => "een controle-uitslag kan niet worden gecorrigeerd",
  } satisfies Record<ErrorCode, (p: ErrorParams) => string>,
} satisfies Messages["errors"];
