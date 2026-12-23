import { api, ValidationError, type FieldErrors } from "../api.ts";
import { badge, emptyState, field, h, pageHeader, section } from "../dom.ts";
import { fmtDate, fmtNumber } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";

const familyHref = (family: string) => `#/prompts/${encodeURIComponent(family)}`;
const versionHref = (family: string, version: string) => `${familyHref(family)}/${encodeURIComponent(version)}`;
const errorLine = (key: string) => h("div", { class: "field-error", "data-error": key });
const showErrors = (lines: Record<string, HTMLElement>, e: FieldErrors) => {
  for (const [k, el] of Object.entries(lines)) el.textContent = e[k] ?? "";
};
const failure = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The list of prompt families, mirroring the scenarios list. */
export async function promptsView(root: HTMLElement): Promise<void> {
  const { families, invalid } = await api.prompts();
  const categories = [...new Set(families.map((f) => f.category))].sort();

  const select = h("select", { id: "category-filter", "aria-label": t().prompts.filterByCategory }, h("option", { value: "" }, t().prompts.allCategories));
  for (const c of categories) select.append(h("option", { value: c }, c));

  const tbody = h("tbody");
  const count = h("span", { class: "muted small" });
  const render = () => {
    const shown = families.filter((f) => !select.value || f.category === select.value);
    tbody.replaceChildren(
      ...shown.map((f) =>
        h(
          "tr",
          { "data-prompt": f.id },
          h("td", {}, h("a", { href: familyHref(f.id) }, f.title)),
          h("td", {}, h("span", { class: "badge category" }, f.category)),
          h("td", {}, f.current),
          h("td", { class: "num" }, fmtNumber(f.scenarioCount)),
        ),
      ),
    );
    count.textContent = t().prompts.showing(shown.length, families.length);
  };
  select.addEventListener("change", render);
  render();

  const warnings = invalid.map((f) =>
    h("div", { class: "error" }, h("strong", { class: "callout-title" }, t().prompts.unreadable(f.file)), h("ul", {}, ...f.errors.map((e) => h("li", {}, e)))),
  );

  root.replaceChildren(
    pageHeader(t().prompts.title, { actions: [h("a", { class: "button primary", href: "#/prompts/new", id: "new-prompt" }, t().prompts.newPrompt)] }),
    ...warnings,
    ...(families.length
      ? [
          h("div", { class: "toolbar" }, select, count),
          h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, t().prompts.columns.prompt), h("th", {}, t().prompts.columns.category), h("th", {}, t().prompts.columns.current), h("th", { class: "num" }, t().prompts.columns.scenarios))), tbody),
        ]
      : [emptyState(t().prompts.empty.title, t().prompts.empty.hint)]),
  );
}

/** Create a family: id, title, category, description and the text of v1. */
export async function newPromptView(root: HTMLElement): Promise<void> {
  const id = h("input", { type: "text", name: "id", placeholder: "support-assistant" });
  const title = h("input", { type: "text", name: "title" });
  const category = h("input", { type: "text", name: "category", placeholder: "customer-support" });
  const description = h("textarea", { name: "description", rows: "2" });
  const content = h("textarea", { name: "content", rows: "20", class: "mono" });
  const lines = { id: errorLine("id"), title: errorLine("title"), category: errorLine("category"), content: errorLine("content") };
  const status = h("span", { class: "status-text" });
  const save = h("button", { type: "button", id: "save", class: "primary" }, t().prompts.form.createPrompt);
  save.addEventListener("click", async () => {
    showErrors(lines, {});
    status.textContent = "";
    try {
      const created = await api.createFamily({ id: id.value, title: title.value, category: category.value, description: description.value, content: content.value });
      location.hash = familyHref(created.id);
    } catch (e) {
      if (e instanceof ValidationError) showErrors(lines, e.errors);
      else status.textContent = failure(e);
    }
  });
  root.replaceChildren(
    pageHeader(t().prompts.newPrompt, { back: { href: "#/prompts", label: t().prompts.title } }),
    h(
      "div",
      { class: "form-narrow" },
      field(t().prompts.form.id, id, { after: [lines.id] }),
      field(t().prompts.form.title, title, { after: [lines.title] }),
      field(t().prompts.form.category, category, { after: [lines.category] }),
      field(t().prompts.form.description, description),
      field(t().prompts.form.textOfV1, content, { after: [lines.content] }),
      h("div", { class: "form-actions" }, save, status),
    ),
  );
}

/** One family: details, and its versions newest first. */
export async function familyView(root: HTMLElement, id: string): Promise<void> {
  const f = await api.family(id);
  const newest = [...f.versions].reverse();

  const editor = h("div");
  const newVersionBox = h("div");
  const detailsButton = h("button", { type: "button", id: "edit-details" }, t().prompts.family.editDetails);
  const newVersionButton = h("button", { type: "button", id: "new-version", class: "primary" }, t().prompts.family.newVersion);
  const reload = () => familyView(root, id);

  detailsButton.addEventListener("click", () => {
    const title = h("input", { type: "text", name: "title" });
    title.value = f.title;
    const category = h("input", { type: "text", name: "category" });
    category.value = f.category;
    const description = h("textarea", { name: "description", rows: "2" });
    description.value = f.description ?? "";
    const lines = { title: errorLine("title"), category: errorLine("category") };
    const status = h("span", { class: "status-text" });
    const save = h("button", { type: "button", class: "primary", id: "save-details" }, t().prompts.family.saveDetails);
    const cancel = h("button", { type: "button" }, t().prompts.family.cancel);
    cancel.addEventListener("click", () => editor.replaceChildren());
    save.addEventListener("click", async () => {
      showErrors(lines, {});
      try {
        await api.updateFamily(id, { title: title.value, description: description.value, category: category.value });
        await reload();
      } catch (e) {
        if (e instanceof ValidationError) showErrors(lines, e.errors);
        else status.textContent = failure(e);
      }
    });
    editor.replaceChildren(
      section(
        null,
        null,
        field(t().prompts.form.title, title, { after: [lines.title] }),
        field(t().prompts.form.category, category, { after: [lines.category] }),
        field(t().prompts.form.description, description),
        h("div", { class: "form-actions" }, save, cancel, status),
      ),
    );
    title.focus();
  });

  newVersionButton.addEventListener("click", () => {
    const from = h("select", { name: "from" });
    for (const v of newest) from.append(h("option", { value: v.id }, v.id === f.current ? t().prompts.currentOption(v.id) : v.id));
    from.value = f.current;
    const vid = h("input", { type: "text", name: "id" });
    vid.value = f.nextVersionId;
    const notes = h("input", { type: "text", name: "notes", placeholder: t().prompts.form.optional });
    const lines = { id: errorLine("id"), from: errorLine("from") };
    const status = h("span", { class: "status-text" });
    const create = h("button", { type: "button", class: "primary", id: "create-version" }, t().prompts.family.createVersion);
    const cancel = h("button", { type: "button" }, t().prompts.family.cancel);
    cancel.addEventListener("click", () => newVersionBox.replaceChildren());
    create.addEventListener("click", async () => {
      showErrors(lines, {});
      try {
        const v = await api.createVersion(id, { id: vid.value, from: from.value, notes: notes.value });
        location.hash = versionHref(id, v.id);
      } catch (e) {
        if (e instanceof ValidationError) showErrors(lines, e.errors);
        else status.textContent = failure(e);
      }
    });
    newVersionBox.replaceChildren(
      section(
        null,
        null,
        h("div", { class: "field-row" }, field(t().prompts.form.copyFrom, from, { after: [lines.from] }), field(t().prompts.form.id, vid, { after: [lines.id] })),
        field(t().prompts.form.notes, notes),
        h("div", { class: "form-actions" }, create, cancel, status),
      ),
    );
    vid.select();
  });

  const makeCurrent = (version: string) => {
    const b = h("button", { type: "button", class: "small", "data-make-current": version }, t().prompts.family.makeCurrent);
    b.addEventListener("click", async () => {
      if (!confirm(t().prompts.family.confirmMakeCurrent(version))) return;
      try {
        await api.makeCurrent(id, version);
        await reload();
      } catch (e) {
        alert(failure(e));
      }
    });
    return b;
  };

  const rows = newest.map((v) =>
    h(
      "tr",
      { "data-version": v.id },
      h(
        "td",
        {},
        h("a", { href: versionHref(id, v.id) }, v.id),
        ...(v.id === f.current ? [" ", h("span", { class: "muted" }, t().prompts.currentMarker)] : []),
        ...(v.notes ? [h("span", { class: "cell-sub" }, v.notes)] : []),
      ),
      h("td", { class: "num" }, t().prompts.runCount(v.runCount)),
      h("td", { class: "num" }, ...(v.id === f.current ? [] : [makeCurrent(v.id)])),
    ),
  );

  root.replaceChildren(
    pageHeader(f.title, {
      back: { href: "#/prompts", label: t().prompts.title },
      titleExtras: [" ", badge(f.category, "neutral", { class: "category" })],
      subtitle: [
        ...(f.description ? [f.description] : []),
        ...(f.currentBy && f.currentAt ? [h("span", { class: "cell-sub", "data-current-by": "" }, t().prompts.family.currentMadeBy(f.currentBy.name ?? t().common.unknownUser, fmtDate(f.currentAt)))] : []),
      ],
      actions: [detailsButton, newVersionButton],
    }),
    editor,
    newVersionBox,
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, t().prompts.columns.version), h("th", { class: "num" }, t().prompts.columns.runs), h("th", {}, ""))), h("tbody", {}, ...rows)),
  );
}

/** One version's text. Plain "Save" while no run has used it, otherwise "Save as new version" or "Save anyway". */
export async function versionView(root: HTMLElement, family: string, version: string): Promise<void> {
  const [f, v] = await Promise.all([api.family(family), api.version(family, version)]);
  const content = h("textarea", { id: "prompt-content", name: "content", rows: "24", class: "mono" });
  content.value = v.content;
  const contentErr = errorLine("content");
  const status = h("span", { class: "status-text" });

  const run = async (action: () => Promise<void>) => {
    contentErr.textContent = "";
    status.textContent = "";
    status.classList.remove("status-ok");
    try {
      await action();
    } catch (e) {
      if (e instanceof ValidationError) contentErr.textContent = e.errors.content ?? Object.values(e.errors).join("; ");
      else status.textContent = failure(e);
    }
  };
  const saveInPlace = (label: string, primary: boolean, id: string) => {
    const b = h("button", { type: "button", id, class: primary ? "primary" : "" }, label);
    b.addEventListener("click", () =>
      run(async () => {
        await api.updateVersion(family, version, content.value);
        status.textContent = t().prompts.version.saved;
        status.classList.add("status-ok");
      }),
    );
    return b;
  };
  const saveAsNew = h("button", { type: "button", id: "save-as-new", class: "primary" }, t().prompts.version.saveAsNew);
  saveAsNew.addEventListener("click", () =>
    run(async () => {
      const created = await api.createVersion(family, { id: f.nextVersionId, from: version, notes: "" });
      await api.updateVersion(family, created.id, content.value);
      location.hash = versionHref(family, created.id);
    }),
  );

  const test = h("a", { class: "button", id: "test-version", href: `#/runs/new?prompt=${encodeURIComponent(family)}/${encodeURIComponent(version)}` }, t().prompts.version.testThis);
  // Try it: pick one of the family's scenarios; the scenario editor opens with this version chosen.
  const tryBox = h("div");
  const tryButton = h("button", { type: "button", id: "try-version" }, t().prompts.version.tryIt);
  tryButton.addEventListener("click", async () => {
    if (tryBox.firstChild) return tryBox.replaceChildren();
    const { scenarios } = await api.scenarios();
    const own = scenarios.filter((sc) => sc.systemPrompt === family);
    if (!own.length) {
      tryBox.replaceChildren(section(null, null, h("p", { class: "muted" }, t().prompts.version.noScenario)));
      return;
    }
    const pick = h("select", { name: "try-scenario", "aria-label": t().prompts.form.scenario });
    for (const sc of own) pick.append(h("option", { value: sc.id }, sc.title));
    const open = h("a", { class: "button primary", id: "try-open", href: "" }, t().prompts.version.openTryIt);
    const sync = () => open.setAttribute("href", `#/scenarios/${encodeURIComponent(pick.value)}?version=${encodeURIComponent(version)}`);
    pick.addEventListener("change", sync);
    sync();
    tryBox.replaceChildren(section(null, null, h("div", { class: "toolbar" }, field(t().prompts.form.scenario, pick), open)));
  });
  const actions = v.used ? [saveAsNew, saveInPlace(t().prompts.version.saveAnyway, false, "save-anyway")] : [saveInPlace(t().prompts.version.save, true, "save")];

  root.replaceChildren(
    pageHeader(`${f.title} / ${version}`, {
      back: { href: familyHref(family), label: f.title },
      titleExtras: v.current ? [" ", h("span", { class: "muted" }, t().prompts.currentMarker)] : [],
      subtitle: [
        ...(v.notes ? [v.notes] : []),
        ...(v.updatedBy && v.updatedAt ? [h("span", { class: "cell-sub", "data-updated-by": "" }, t().prompts.version.lastChangedBy(v.updatedBy.name ?? t().common.unknownUser, fmtDate(v.updatedAt)))] : []),
      ],
      actions: [tryButton, test],
    }),
    tryBox,
    h("div", {}, field(t().prompts.form.promptText, content, { after: [contentErr] }), h("div", { class: "form-actions" }, ...actions, status)),
  );
}
