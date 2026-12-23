import type { Messages } from "../en/index.ts";

export const app = {
  loading: "Laden…",
  somethingWentWrong: "Er ging iets mis",
  tryAgain: "Opnieuw proberen",
  goToRuns: "Naar runs",
  pageNotFound: "Pagina niet gevonden",
  nothingHere: "Hier is niets",
  noPageAt: (path: string) => `Er is geen pagina op ${path}.`,
  goToScenarios: "Naar scenario's",
  discardChanges: "Van taal wisselen laadt deze pagina opnieuw. Niet-opgeslagen wijzigingen weggooien?",
} satisfies Messages["app"];
