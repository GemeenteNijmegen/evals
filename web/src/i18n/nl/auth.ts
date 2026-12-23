import type { Messages } from "../en/index.ts";

export const auth = {
  accessDeniedTitle: "Geen toegang",
  accessDenied: "Je account heeft geen toegang tot deze app. Vraag een beheerder om toegang en log daarna opnieuw in.",
  signInFailedTitle: "Inloggen mislukt",
  signInFailed: "Het inloggen is niet gelukt. Probeer het opnieuw.",
  signInAgain: "Opnieuw inloggen",
  signedOutTitle: "Uitgelogd",
  signedOut: "Je bent uitgelogd.",
  signIn: "Inloggen",
  documentTitle: (title: string) => `${title} · Evals`,
  signedInLogOut: (user: string) => `Ingelogd als ${user}. Klik om uit te loggen.`,
} satisfies Messages["auth"];
