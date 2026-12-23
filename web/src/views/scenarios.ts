import { api } from "../api.ts";
import { emptyState, h, pageHeader } from "../dom.ts";
import { t } from "../i18n/index.ts";

export async function scenariosView(root: HTMLElement): Promise<void> {
  const m = t().scenarios;
  const { scenarios, invalid } = await api.scenarios();
  const categories = [...new Set(scenarios.map((s) => s.category))].sort();

  const select = h("select", { id: "category-filter", "aria-label": m.filterByCategory }, h("option", { value: "" }, m.allCategories));
  for (const c of categories) select.append(h("option", { value: c }, c));

  const tbody = h("tbody");
  const count = h("span", { class: "muted small" });
  const render = () => {
    const shown = scenarios.filter((s) => !select.value || s.category === select.value);
    tbody.replaceChildren(
      ...shown.map((s) =>
        h(
          "tr",
          { "data-scenario": s.id },
          h("td", {}, h("a", { href: `#/scenarios/${encodeURIComponent(s.id)}` }, s.title)),
          h("td", {}, h("span", { class: "badge category" }, s.category)),
        ),
      ),
    );
    count.textContent = m.showing(shown.length, scenarios.length);
  };
  select.addEventListener("change", render);
  render();

  const warnings = invalid.map((f) =>
    h("div", { class: "error" }, h("strong", { class: "callout-title" }, m.invalidFile(f.file)), h("ul", {}, ...f.errors.map((e) => h("li", {}, e)))),
  );

  const newButton = h("a", { class: "button primary", href: "#/scenarios/new", id: "new-scenario" }, m.newScenario);
  root.replaceChildren(
    pageHeader(m.title, { subtitle: m.subtitle, actions: [newButton] }),
    ...warnings,
    ...(scenarios.length
      ? [
          h("div", { class: "toolbar" }, select, count),
          h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, m.columnScenario), h("th", {}, m.columnCategory))), tbody),
        ]
      : [emptyState(m.emptyTitle, m.emptyBody)]),
  );
}
