import { MAX_TURNS } from "../../../src/core/limits.ts";
import type { Scenario } from "../../../src/core/schema.ts";
import { scenarioFieldName } from "../field-names.ts";
import { api, ValidationError, type FieldErrors } from "../api.ts";
import { card, field, h, pageHeader, spinner } from "../dom.ts";
import { fmtDate } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";
import { blankCriterion, canStopOnFail, newRubric, setCriterionText, criterionToForm, criterionToPayload, stopOnFailBlocked, type CheckType, type CriterionForm } from "../rubric-form.ts";
import { loadModels, modelPicker, modelsNote } from "../models.ts";
import type { RubricLike } from "./conversation.ts";
import { renderTryResult } from "./try-result.ts";

interface Form {
  id: string;
  title: string;
  category: string;
  systemPrompt: string;
  persona: string;
  goal: string;
  opening: string[];
  maxTurns: string;
  rubric: CriterionForm[];
}

function toForm(s?: Scenario): Form {
  return {
    id: s?.id ?? "",
    title: s?.title ?? "",
    category: s?.category ?? "",
    systemPrompt: s?.systemPrompt ?? "",
    persona: s?.user.persona ?? "",
    goal: s?.user.goal ?? "",
    opening: [...(s?.user.opening ?? [])],
    maxTurns: String(s?.user.maxTurns ?? 6),
    rubric: s ? s.rubric.map(criterionToForm) : newRubric(),
  };
}

function toPayload(f: Form) {
  return {
    id: f.id,
    title: f.title,
    category: f.category,
    systemPrompt: f.systemPrompt,
    user: {
      persona: f.persona,
      goal: f.goal,
      opening: f.opening.filter((o) => o.trim() !== ""),
      maxTurns: f.maxTurns.trim() === "" ? undefined : Number(f.maxTurns),
    },
    rubric: f.rubric.map(criterionToPayload),
  };
}

/** Create (no id) or edit (id) a scenario. The scenario id is immutable once saved. `tryVersion` preselects the Try it panel's prompt version. */
export async function scenarioEditorView(root: HTMLElement, id?: string, tryVersion?: string): Promise<void> {
  const [existing, { families }, models] = await Promise.all([id ? api.scenario(id) : undefined, api.prompts(), loadModels()]);
  const m = t().scenarios;
  const ed = m.editor;
  const ti = m.tryIt;
  const form = toForm(existing);
  let errors: FieldErrors = {};
  let saved = "";

  const err = (key: string) => h("div", { class: "field-error", "data-error": key }, errors[key] ?? "");

  const text = (label: string, key: "id" | "title" | "category", opts: { readonly?: boolean; help?: string; placeholder?: string } = {}) => {
    const input = h("input", { type: "text", name: key, ...(opts.placeholder ? { placeholder: opts.placeholder } : {}) });
    input.value = form[key];
    input.readOnly = !!opts.readonly;
    input.addEventListener("input", () => (form[key] = input.value));
    return field(label, input, { help: opts.help, after: [err(key)] });
  };
  const area = (label: string, key: "persona" | "goal", name: string, help: string) => {
    const el = h("textarea", { rows: "3", name });
    el.value = form[key];
    el.addEventListener("input", () => (form[key] = el.value));
    return field(label, el, { help, after: [err(name)] });
  };

  const promptSelect = h("select", { name: "systemPrompt" }, h("option", { value: "" }, ed.choosePrompt));
  for (const f of families) promptSelect.append(h("option", { value: f.id }, f.title));
  if (form.systemPrompt && !families.some((f) => f.id === form.systemPrompt)) promptSelect.append(h("option", { value: form.systemPrompt }, ed.missingPrompt(form.systemPrompt)));
  promptSelect.value = form.systemPrompt;
  promptSelect.addEventListener("change", () => {
    form.systemPrompt = promptSelect.value;
    refreshVersions();
  });

  const openingBox = h("div", { id: "opening" });
  const rubricBox = h("div", { id: "rubric" });
  const status = h("span", { class: "status-text" });

  const renderOpening = () => {
    openingBox.replaceChildren(
      ...form.opening.map((turn, i) => {
        const el = h("textarea", { rows: "2", "data-opening": String(i), "aria-label": ed.openingTurnLabel(i + 1) });
        el.value = turn;
        el.addEventListener("input", () => (form.opening[i] = el.value));
        const remove = h("button", { type: "button", class: "small ghost danger-text" }, ed.remove);
        remove.addEventListener("click", () => {
          form.opening.splice(i, 1);
          renderOpening();
        });
        return h("div", { class: "row" }, el, remove);
      }),
      err("user.opening"),
    );
  };

  const renderRubric = () => {
    rubricBox.replaceChildren(
      ...form.rubric.map((c, i) => {
        const idInput = h("input", { type: "text", "data-rubric-id": String(i), placeholder: ed.criterionIdPlaceholder, "aria-label": ed.criterionIdLabel(i + 1) });
        idInput.value = c.id;
        idInput.addEventListener("input", () => {
          c.id = idInput.value;
          c.idTouched = true;
        });
        const text = h("textarea", { rows: "2", "data-rubric-criterion": String(i), placeholder: ed.criterionPlaceholder, "aria-label": ed.criterionLabel(i + 1) });
        text.value = c.criterion;
        text.addEventListener("input", () => {
          setCriterionText(c, text.value);
          idInput.value = c.id;
        });
        const critical = h("input", { type: "checkbox", "data-rubric-critical": String(i) });
        critical.checked = c.critical;
        critical.addEventListener("change", () => (c.critical = critical.checked));
        const select = (name: string, options: [string, string][], value: string, onChange: (v: string) => void) => {
          const el = h("select", { [name]: String(i) }, ...options.map(([v, label]) => h("option", { value: v }, label)));
          el.value = value;
          el.addEventListener("change", () => onChange(el.value));
          return el;
        };
        const gradedBy = h(
          "div",
          { class: "criterion-meta" },
          h(
            "label",
            { class: "id-label", title: ed.gradedByHelp },
            ed.gradedByLabel,
            select("data-rubric-graded", [["judge", ed.gradedByJudge], ["check", ed.gradedByCheck]], c.graded, (v) => {
              c.graded = v as CriterionForm["graded"];
              renderRubric();
            }),
          ),
        );
        const checkBox = h("div", { class: "criterion-check", "data-rubric-check": String(i) });
        if (c.graded === "check") {
          const typeSel = select("data-rubric-check-type", [["notContains", ed.checkTypeNotContains], ["contains", ed.checkTypeContains], ["maxWords", ed.checkTypeMaxWords]], c.checkType, (v) => {
            c.checkType = v as CheckType;
            renderRubric();
          });
          const row = h("div", { class: "criterion-meta" }, h("label", { class: "id-label" }, ed.checkTypeLabel, typeSel));
          if (c.checkType === "maxWords") {
            const max = h("input", { type: "number", min: "1", step: "1", "data-rubric-check-max": String(i), "aria-label": ed.maxWordsLabel });
            max.value = c.max;
            max.addEventListener("input", () => (c.max = max.value));
            row.append(h("label", { class: "id-label" }, ed.maxWordsLabel, max));
            checkBox.append(row, err(`rubric.${i}.check.max`));
          } else {
            const mode = select("data-rubric-match-mode", [["text", ed.matchModeText], ["pattern", ed.matchModePattern]], c.matchMode, (v) => {
              c.matchMode = v as CriterionForm["matchMode"];
              renderRubric();
            });
            const value = h("input", {
              type: "text",
              "data-rubric-match": String(i),
              "aria-label": ed.matchValueLabel,
              placeholder: c.matchMode === "pattern" ? ed.matchPatternPlaceholder : ed.matchTextPlaceholder,
            });
            value.value = c.matchValue;
            value.addEventListener("input", () => (c.matchValue = value.value));
            const ignore = h("input", { type: "checkbox", "data-rubric-ignore-case": String(i) });
            ignore.checked = c.ignoreCase;
            ignore.addEventListener("change", () => (c.ignoreCase = ignore.checked));
            row.append(h("label", { class: "id-label" }, ed.matchModeLabel, mode), value, h("label", { class: "inline" }, ignore, ed.ignoreCaseLabel));
            checkBox.append(row, err(`rubric.${i}.check.text`), err(`rubric.${i}.check.pattern`), err(`rubric.${i}.check`));
          }
          if (canStopOnFail(c)) {
            const stop = h("input", { type: "checkbox", "data-rubric-stop": String(i) });
            stop.checked = c.stopOnFail;
            stop.addEventListener("change", () => (c.stopOnFail = stop.checked));
            checkBox.append(h("div", { class: "criterion-meta" }, h("label", { class: "inline", title: ed.stopOnFailHelp }, stop, ed.stopOnFailLabel)));
          }
          if (stopOnFailBlocked(c)) {
            const stop = h("input", { type: "checkbox", "data-rubric-stop": String(i) });
            stop.checked = false;
            stop.disabled = true;
            checkBox.append(
              h("div", { class: "criterion-meta" }, h("label", { class: "inline" }, stop, ed.stopOnFailLabel)),
              h("p", { class: "muted", "data-rubric-stop-help": String(i) }, ed.stopOnFailUnavailable),
            );
          }
          checkBox.append(err(`rubric.${i}.stopOnFail`), err(`rubric.${i}.check.type`));
        }
        const btn = (label: string, attr: string, fn: () => void, disabled = false, extra = "") => {
          const b = h("button", { type: "button", class: `small ghost ${extra}`.trim(), [attr]: String(i) }, label);
          b.disabled = disabled;
          b.addEventListener("click", fn);
          return b;
        };
        return h(
          "div",
          { class: "criterion" },
          h(
            "div",
            { class: "criterion-head" },
            h("span", { class: "criterion-num" }, ed.criterionLabel(i + 1)),
            h(
              "div",
              { class: "criterion-actions" },
              btn(
                ed.remove,
                "data-rubric-remove",
                () => {
                  form.rubric.splice(i, 1);
                  renderRubric();
                },
                false,
                "danger-text",
              ),
            ),
          ),
          text,
          err(`rubric.${i}.criterion`),
          gradedBy,
          checkBox,
          h(
            "div",
            { class: "criterion-meta" },
            h("label", { class: "id-label" }, ed.criterionIdShort, idInput),
            h("label", { class: "inline", title: ed.criticalHelp }, critical, ed.criticalLabel),
          ),
          err(`rubric.${i}.id`),
        );
      }),
      err("rubric"),
    );
  };

  const addTurn = h("button", { type: "button", id: "add-opening" }, ed.addOpening);
  addTurn.addEventListener("click", () => {
    form.opening.push("");
    renderOpening();
  });
  const addCriterion = h("button", { type: "button", id: "add-criterion" }, ed.addCriterion);
  addCriterion.addEventListener("click", () => {
    form.rubric.push(blankCriterion());
    renderRubric();
  });

  const maxTurns = h("input", { type: "number", min: "1", max: String(MAX_TURNS), name: "user.maxTurns" });
  maxTurns.value = form.maxTurns;
  maxTurns.addEventListener("input", () => (form.maxTurns = maxTurns.value));

  const save = h("button", { type: "button", id: "save", class: "primary" }, existing ? ed.save : ed.create);
  const formEl = h("div", { class: "form form-narrow" });

  /** Rebuild the whole form so error messages land under their fields. Input values live in `form`. */
  const render = () => {
    renderOpening();
    renderRubric();
    const summary = Object.keys(errors).length
      ? h("div", { class: "error", role: "alert" }, ed.notSaved)
      : h("span");
    formEl.replaceChildren(
      summary,
      card(
        ed.basics,
        null,
        text(ed.titleLabel, "title", { help: ed.titleHelp }),
        h(
          "div",
          { class: "field-row" },
          text(ed.idLabel, "id", {
            readonly: !!existing,
            help: existing ? ed.idHelpExisting : ed.idHelpNew,
            placeholder: ed.idPlaceholder,
          }),
          text(ed.categoryLabel, "category", { help: ed.categoryHelp, placeholder: ed.categoryPlaceholder }),
        ),
        field(ed.promptLabel, promptSelect, { after: [err("systemPrompt")] }),
      ),
      card(
        ed.simulatedUser,
        ed.simulatedUserIntro,
        area(ed.personaLabel, "persona", "user.persona", ed.personaHelp),
        area(ed.goalLabel, "goal", "user.goal", ed.goalHelp),
        field(ed.maxTurnsLabel, maxTurns, { help: ed.maxTurnsHelp, after: [err("user.maxTurns")] }),
        h("h3", {}, ed.openingHeading),
        h("p", { class: "section-intro" }, ed.openingIntro),
        openingBox,
        addTurn,
      ),
      card(ed.rubric, ed.rubricIntro, rubricBox, addCriterion),
      h("div", { class: "form-actions" }, save, status),
    );
  };

  save.addEventListener("click", async () => {
    status.textContent = "";
    status.classList.remove("status-ok");
    try {
      const payload = toPayload(form);
      const result = existing ? await api.updateScenario(existing.id, payload) : await api.createScenario(payload);
      errors = {};
      if (!existing) {
        location.hash = `#/scenarios/${encodeURIComponent(result.id)}`;
        return;
      }
      saved = ed.saved;
    } catch (e) {
      if (!(e instanceof ValidationError)) {
        status.textContent = String(e);
        return;
      }
      errors = e.errors;
      saved = "";
    }
    render();
    status.textContent = saved;
    status.classList.toggle("status-ok", saved !== "");
  });

  const tryBox = h("div", { id: "try" });
  const modelInput = modelPicker(models, "try-model", { role: "model" });
  const trySimulator = modelPicker(models, "try-simulator-model", { defaultModel: models.defaults.simulator, role: "simulator" });
  const tryJudge = modelPicker(models, "try-judge-model", { defaultModel: models.defaults.judge, role: "judge" });
  const paramsInput = h("textarea", { rows: "2", name: "try-params", class: "mono" });
  paramsInput.value = "{}";
  const versionSelect = h("select", { name: "try-version" });
  // The family's versions, newest first; the current one is selected unless `tryVersion` names another.
  const refreshVersions = (preferred?: string) => {
    const fam = families.find((f) => f.id === form.systemPrompt);
    const newest = [...(fam?.versions ?? [])].reverse();
    versionSelect.replaceChildren(...newest.map((v) => h("option", { value: v.id }, v.id === fam?.current ? ti.currentSuffix(v.id) : v.id)));
    versionSelect.value = preferred && newest.some((v) => v.id === preferred) ? preferred : (fam?.current ?? "");
  };
  refreshVersions(tryVersion);
  const tryBtn = h("button", { type: "button", id: "try-it", class: "primary" }, ti.button);
  const tryStatus = h("span", { class: "status-text" });
  tryBtn.addEventListener("click", async () => {
    tryBox.replaceChildren();
    let params: unknown;
    try {
      params = JSON.parse(paramsInput.value.trim() || "{}");
    } catch {
      tryBox.replaceChildren(h("div", { class: "error" }, ti.invalidParams));
      return;
    }
    tryBtn.disabled = true;
    tryStatus.replaceChildren(spinner(ti.running));
    try {
      const result = await api.tryIt(toPayload(form), modelInput.value, params, versionSelect.value, { simulatorModel: trySimulator.value, judgeModel: tryJudge.value });
      // The form keeps check fields apart; the renderer needs each criterion's check as sent (for the max of maxWords).
      const rubric = form.rubric.map((c) => ({ ...c, check: criterionToPayload(c).check as RubricLike["check"] }));
      tryBox.replaceChildren(renderTryResult(result, rubric));
    } catch (e) {
      const msg =
        e instanceof ValidationError
          ? Object.entries(e.errors).map(([k, v]) => `${scenarioFieldName(k)}: ${v}`).join("; ")
          : e instanceof Error
            ? e.message
            : String(e);
      tryBox.replaceChildren(h("div", { class: "error", "data-try-error": "" }, msg));
    } finally {
      tryBtn.disabled = false;
      tryStatus.textContent = "";
    }
  });
  const trySection = h(
    "section",
    { class: "card try-it" },
    h("h2", {}, ti.title),
    h("p", { class: "section-intro" }, ti.intro),
    h(
      "div",
      { class: "field-row" },
      field(ti.modelLabel, modelInput, { help: ti.modelHelp }),
      field(ti.versionLabel, versionSelect),
    ),
    field(ti.paramsLabel, paramsInput, { help: ti.paramsHelp }),
    h("div", { class: "field-row" }, field(ti.simulatorLabel, trySimulator), field(ti.judgeLabel, tryJudge)),
    ...[modelsNote(models)].filter((n) => n !== null),
    h("div", { class: "toolbar" }, tryBtn, tryStatus),
    tryBox,
  );

  root.replaceChildren(
    pageHeader(existing ? existing.title : m.newScenarioTitle, {
      back: { href: "#/scenarios", label: m.title },
      subtitle: existing
        ? existing.updatedBy && existing.updatedAt
          ? h("span", { "data-updated-by": "" }, ed.lastChangedBy(existing.updatedBy.name ?? t().common.unknownUser, fmtDate(existing.updatedAt)))
          : undefined
        : m.newScenarioSubtitle,
    }),
    formEl,
    h("div", { class: "form-narrow" }, trySection),
  );
  render();
}
