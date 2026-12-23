import { emptyState, h, pageHeader } from "../dom.ts";
import { t } from "../i18n/index.ts";

/** The pages the server serves at `/auth/denied` (no access), `/auth/signed-out` and `/auth/callback` (a failed sign-in); they make no API calls. */
export function authErrorView(root: HTMLElement, kind: "denied" | "failed" | "signedOut"): void {
  const m = t().auth;
  const title = { denied: m.accessDeniedTitle, failed: m.signInFailedTitle, signedOut: m.signedOutTitle }[kind];
  const text = { denied: m.accessDenied, failed: m.signInFailed, signedOut: m.signedOut }[kind];
  root.replaceChildren(pageHeader(title), emptyState(title, text, h("a", { class: "button", href: "/auth/login" }, kind === "signedOut" ? m.signIn : m.signInAgain)));
  document.title = m.documentTitle(title);
}
