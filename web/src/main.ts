import { parseVersionId } from "../../src/core/run-types.ts";
import { api, type Me } from "./api.ts";
import { emptyState, h, pageHeader } from "./dom.ts";
import { getLocale, initLocale, onLocaleChange, setLocale, t, type Locale } from "./i18n/index.ts";
import { familyView, newPromptView, promptsView, versionView } from "./views/prompts.ts";
import { newRunView, runDetailView, runsView } from "./views/runs.ts";
import { authErrorView } from "./views/auth.ts";
import { compareView } from "./views/compare.ts";
import { reviewView } from "./views/review.ts";
import { scorecardView } from "./views/scorecard.ts";
import { scenarioEditorView } from "./views/scenario-editor.ts";
import { scenariosView } from "./views/scenarios.ts";
import { uiPreviewView } from "./views/ui-preview.ts";

type View = (root: HTMLElement, param?: string, query?: URLSearchParams) => Promise<void>;
const routes: [RegExp, View][] = [
  [/^\/scenarios$/, scenariosView],
  [/^\/scenarios\/new$/, (r) => scenarioEditorView(r)],
  [/^\/scenarios\/([^/]+)$/, (r, id, q) => scenarioEditorView(r, id, q?.get("version") ?? undefined)],
  [/^\/runs$/, runsView],
  [/^\/runs\/new$/, (r, _p, q) => newRunView(r, q)],
  [/^\/runs\/([a-z0-9]+)$/, (r, id, q) => runDetailView(r, id!, q?.get("conversations") ?? undefined)],
  [/^\/scorecard\/([a-z0-9]+)$/, (r, id, q) => scorecardView(r, id!, q?.get("baseline") ?? undefined)],
  [/^\/review\/([a-z0-9]+)$/, (r, id, q) => reviewView(r, id!, q?.get("baseline") ?? undefined)],
  [/^\/compare$/, (r, _p, q) => compareView(r, q?.get("a") ?? "", q?.get("b") ?? "")],
  [/^\/ui$/, uiPreviewView],
  [/^\/prompts$/, promptsView],
  [/^\/prompts\/new$/, newPromptView],
  [/^\/prompts\/([^/]+)$/, (r, id) => familyView(r, id!)],
  [/^\/prompts\/([^/]+\/[^/]+)$/, (r, p) => {
    const ref = parseVersionId(p)!;
    return versionView(r, ref.family, ref.version);
  }],
];

const sections = ["scenarios", "prompts", "runs"] as const;
/** The signed-in user, shown in the nav as a log-out control; set in auth mode only (local mode has no login). */
let signedIn: Me | undefined;
const languages: [Locale, string][] = [["nl", "NL"], ["en", "EN"]];

/** Main nav and NL/EN switcher, built in TS so the labels follow the active language. */
function renderNav(): void {
  const inner = document.querySelector(".app-header-inner")!;
  inner.querySelector(".app-nav")?.remove();
  inner.querySelector(".lang-switch")?.remove();
  inner.querySelector(".nav-user")?.remove();
  const nav = h("nav", { class: "app-nav", "aria-label": t().nav.main }, ...sections.map((s) => h("a", { href: `#/${s}`, "data-section": s }, t().nav[s])));
  const switcher = h("div", { class: "lang-switch", role: "group", "aria-label": t().nav.language });
  for (const [locale, label] of languages) {
    const b = h("button", { type: "button", lang: locale, "aria-pressed": String(getLocale() === locale) }, label);
    b.addEventListener("click", () => {
      if (locale === getLocale()) return;
      if (pageEdited && !confirm(t().app.discardChanges)) return;
      setLocale(locale);
    });
    switcher.append(b);
  }
  inner.append(nav);
  if (signedIn) {
    // One control: who is signed in, and clicking it logs out (locally, unless the operator set OIDC_LOGOUT=idp).
    const who = signedIn.username ?? signedIn.name;
    const label = t().auth.signedInLogOut(who);
    const user = h("button", { class: "nav-user", type: "button", title: label, "aria-label": label }, who);
    user.addEventListener("click", () => void api.logout().then((r) => location.assign(r.redirectTo), (e) => alert((e as Error).message)));
    inner.append(user);
  }
  inner.append(switcher);
}

/** Nav section a path belongs to: scorecard, review and compare live under Runs. */
function markNav(path: string): void {
  const first = path.split("/")[1] ?? "";
  const section = ["scorecard", "review", "compare"].includes(first) ? "runs" : first;
  for (const a of document.querySelectorAll<HTMLAnchorElement>(".app-nav a")) {
    if (a.dataset.section === section) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
}

/** True once the user typed or changed something on the current page; a language switch re-renders it from the server. */
let pageEdited = false;
document.getElementById("app")!.addEventListener("input", () => (pageEdited = true));
document.getElementById("app")!.addEventListener("change", () => (pageEdited = true));

let routeSeq = 0;
async function route(): Promise<void> {
  const root = document.getElementById("app")!;
  const [path, search = ""] = (location.hash.slice(1) || "/scenarios").split("?");
  const query = new URLSearchParams(search);
  const seq = ++routeSeq;
  pageEdited = false;
  markNav(path!);
  window.scrollTo(0, 0);
  for (const [re, view] of routes) {
    const m = re.exec(path!);
    if (!m) continue;
    // Show a loading line only if the view takes a moment, so fast pages don't flicker.
    const loading = setTimeout(() => {
      if (seq === routeSeq) root.replaceChildren(h("div", { class: "loading", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), t().app.loading));
    }, 200);
    try {
      await view(root, m[1] ? decodeURIComponent(m[1]) : undefined, query);
    } catch (e) {
      const retry = h("button", { type: "button" }, t().app.tryAgain);
      retry.addEventListener("click", () => void route());
      root.replaceChildren(
        pageHeader(t().app.somethingWentWrong),
        h("div", { class: "error", role: "alert" }, String(e instanceof Error ? e.message : e)),
        h("div", { class: "toolbar" }, retry, h("a", { href: "#/runs" }, t().app.goToRuns)),
      );
    } finally {
      clearTimeout(loading);
    }
    if (seq === routeSeq) document.title = `${root.querySelector("h1")?.textContent?.trim() || "Evals"} · Evals`;
    return;
  }
  root.replaceChildren(pageHeader(t().app.pageNotFound), emptyState(t().app.nothingHere, t().app.noPageAt(path!), h("a", { class: "button", href: "#/scenarios" }, t().app.goToScenarios)));
  document.title = `${t().app.pageNotFound} · Evals`;
}

initLocale();
renderNav();
const authPage = ({ "/auth/denied": "denied", "/auth/callback": "failed", "/auth/signed-out": "signedOut" } as const)[location.pathname as "/auth/denied" | "/auth/callback" | "/auth/signed-out"];
onLocaleChange(() => {
  renderNav();
  if (authPage) authErrorView(document.getElementById("app")!, authPage);
  else void route();
});
if (authPage) {
  authErrorView(document.getElementById("app")!, authPage);
  // The nav's links only change the hash; leave the auth page for the app itself (which sends to login when needed).
  window.addEventListener("hashchange", () => location.assign(`/${location.hash}`));
} else {
  window.addEventListener("hashchange", route);
  void route();
  // Auth mode: show who is signed in. A 401 here sends the browser to the login (see api.ts).
  api.me().then(
    (me) => {
      if (me.csrfToken) {
        signedIn = me;
        renderNav();
        markNav((location.hash.slice(1) || "/scenarios").split("?")[0]!);
      }
    },
    () => {},
  );
}
