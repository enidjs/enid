/**
 * Forms on pages (BUILD_PLAN M3-2): the form@1 primitive and the markup of a form step.
 *
 * form@1 places a form node on a page: { "form": "<form node id>" }. The host renders it from a
 * FormView (@enidjs/server formService.view), with renderForm; outside a host that runs forms,
 * it shows a notice. The markup is plain HTML that works without JavaScript: each step posts to
 * /_enid/forms/<id>, and the server answers with the next step.
 *
 * - Every string from the graph or the visitor is a text node or an escaped attribute value
 *   (threat T-05). The only URLs are the form's own action and #anchors within the page.
 * - Each control sits inside its label; errors are tied to their field (aria-describedby) and
 *   listed at the top with links to each field.
 * - The primary button comes first in the markup, so Enter moves forward rather than back; CSS
 *   shows Back, Save, and Next in that order. Back and Save skip browser validation.
 * - A honeypot field, hidden from people and screen readers, catches simple bots (T-13).
 */
import { createElement, type ReactNode } from "react";
import { z } from "zod";
import { FieldNameSchema, defineComponent, Id, ParamBinding, type FieldView, type FormView } from "@enidjs/core";

const h = createElement;

/** form@1: a form node, by id, rendered by the host. */
export const form = defineComponent({
  id: "form",
  version: 1,
  props: z.object({
    /** The id of a form node in this version. */
    form: Id,
    /**
     * Changes one of the signed-in visitor's own records (Track A2): { "$param": "id" }. The form's
     * fields are filled from the record, on one page, and saving updates it. The collection must
     * allow update "own".
     */
    record: ParamBinding.optional(),
    /**
     * "visitor": what is sent is stored as a record the signed-in visitor owns, on one page (the
     * collection must allow create "own"). Without record or owner, the form is a lead form.
     */
    owner: z.literal("visitor").optional(),
    /**
     * Fields the page fills in, not the visitor: { "ticket": { "$param": "id" } } on a ticket's page.
     * The form asks for the field; it is sent hidden, so it saves typing and is not a rule about
     * what may be sent. A reference is checked when it is stored.
     */
    set: z
      .record(FieldNameSchema, ParamBinding)
      .refine((s) => Object.keys(s).length <= 4, "At most 4 fields.")
      .optional(),
  }),
  render: (p) =>
    h(
      "div",
      { className: "enid-form enid-form-unavailable", id: `enid-form-${p.form}` },
      h("p", { className: "enid-text" }, "This form is not available here."),
    ),
});

const fieldId = (formId: string, name: string) => `enid-field-${formId}-${name}`.replace(/[^A-Za-z0-9_:.-]/g, "-");

function control(view: FormView, f: FieldView): ReactNode {
  if (f.fixed) return h("input", { type: "hidden", name: f.name, value: f.value, key: f.name });
  const id = fieldId(view.formId, f.name);
  const describedBy = [f.help ? `${id}-help` : "", f.error ? `${id}-error` : ""].filter(Boolean).join(" ");
  const common = {
    id,
    name: f.name,
    required: f.required,
    ...(f.error ? { "aria-invalid": "true" as const } : {}),
    ...(describedBy ? { "aria-describedby": describedBy } : {}),
  };
  const help = f.help ? h("span", { className: "enid-input-help", id: `${id}-help` }, f.help) : null;
  const error = f.error ? h("span", { className: "enid-form-error", id: `${id}-error` }, f.error) : null;
  const label = (text: string) =>
    h("span", { className: "enid-input-label" }, text, f.required ? h("span", { className: "enid-input-required" }, " (required)") : null);

  if (f.type === "boolean") {
    return h(
      "div",
      { className: "enid-check", key: f.name },
      h("input", { ...common, type: "checkbox", value: "on", defaultChecked: f.value === "on", className: "enid-check-control" }),
      h("label", { htmlFor: id }, label(f.label)),
      help,
      error,
    );
  }
  let input: ReactNode;
  if (f.type === "longtext") {
    input = h("textarea", {
      ...common,
      className: "enid-input-control",
      rows: 5,
      defaultValue: f.value,
      ...(f.placeholder ? { placeholder: f.placeholder } : {}),
    });
  } else if (f.type === "enum") {
    input = h(
      "select",
      { ...common, className: "enid-input-control", defaultValue: f.value },
      h("option", { value: "" }, "Choose one"),
      ...(f.options ?? []).map((o) => h("option", { key: o.value, value: o.value }, o.label)),
    );
  } else {
    const type = f.type === "reference" ? "text" : f.type;
    const autoComplete = f.type === "email" ? "email" : f.type === "tel" ? "tel" : f.type === "url" ? "url" : undefined;
    input = h("input", {
      ...common,
      type,
      className: "enid-input-control",
      defaultValue: f.value,
      ...(autoComplete ? { autoComplete } : {}),
      ...(f.placeholder ? { placeholder: f.placeholder } : {}),
    });
  }
  return h("div", { className: "enid-input", key: f.name }, h("label", { htmlFor: id }, label(f.label)), input, help, error);
}

const NOTICES = {
  saved: "Your answers are saved for 7 days. Come back to this page to finish.",
  changed: "This form changed since you opened it. Check your answers, then send it again.",
} as const;

/** One step of a form, or its confirmation, as plain HTML. returnPath is the page it is on. */
export function renderForm(view: FormView, returnPath: string): ReactNode {
  const hidden = (name: string, value: string) => h("input", { type: "hidden", name, value, key: name });
  const box = (...children: ReactNode[]) => h("div", { className: "enid-form", id: `enid-form-${view.formId}` }, ...children);
  const title = view.title ? h("h2", { className: "enid-form-title" }, view.title) : null;

  if (view.done) {
    return box(
      title,
      h("p", { className: "enid-form-done", role: "status" }, view.done.message),
      h(
        "form",
        { method: "post", action: view.action, className: "enid-form-again" },
        hidden("_action", "reset"),
        hidden("_return", returnPath),
        h("button", { type: "submit", className: "enid-button enid-variant-secondary enid-size-sm" }, "Send another"),
      ),
    );
  }

  const errors = view.fields.filter((f) => f.error);
  const consentError = view.consent?.error;
  const summary =
    errors.length || consentError
      ? h(
          "div",
          { className: "enid-form-errors", role: "alert" },
          h("p", null, "Please check:"),
          h(
            "ul",
            null,
            ...errors.map((f) => h("li", { key: f.name }, h("a", { href: `#${fieldId(view.formId, f.name)}` }, `${f.label}: ${f.error}`))),
            consentError ? h("li", { key: "_consent" }, h("a", { href: `#${fieldId(view.formId, "_consent")}` }, consentError)) : null,
          ),
        )
      : null;
  const consentId = fieldId(view.formId, "_consent");
  const consent = view.consent
    ? h(
        "div",
        { className: "enid-check enid-form-consent" },
        h("input", {
          type: "checkbox",
          id: consentId,
          name: "_consent",
          value: "on",
          className: "enid-check-control",
          required: view.consent.required,
          ...(consentError ? { "aria-invalid": "true" as const, "aria-describedby": `${consentId}-error` } : {}),
        }),
        h("label", { htmlFor: consentId }, view.consent.text),
        consentError ? h("span", { className: "enid-form-error", id: `${consentId}-error` }, consentError) : null,
      )
    : null;
  // Each its own box, never ticked for them and never required.
  const passOn = (view.passOn ?? []).map((p) => {
    const id = fieldId(view.formId, p.name);
    return h(
      "div",
      { className: "enid-check enid-form-consent", key: p.name },
      h("input", { type: "checkbox", id, name: p.name, value: "on", className: "enid-check-control" }),
      h("label", { htmlFor: id }, p.text),
    );
  });

  return box(
    title,
    view.notice ? h("p", { className: "enid-form-notice", role: "status" }, NOTICES[view.notice]) : null,
    summary,
    h(
      "form",
      { method: "post", action: view.action, className: "enid-form-body" },
      hidden("_v", view.version),
      hidden("_key", view.key),
      hidden("_step", view.step.id),
      hidden("_return", returnPath),
      view.final ? hidden("_final", "1") : null,
      h(
        "div",
        { className: "enid-form-hp", "aria-hidden": "true" },
        h(
          "label",
          null,
          "Leave this empty",
          h("input", { type: "text", name: "_hp", tabIndex: -1, autoComplete: "off", defaultValue: "" }),
        ),
      ),
      view.step.number > 1 || view.step.title
        ? h(
            "div",
            { className: "enid-form-step" },
            h("p", { className: "enid-form-progress" }, `Step ${view.step.number}`),
            view.step.title ? h("h3", { className: "enid-form-step-title" }, view.step.title) : null,
            view.step.description ? h("p", { className: "enid-form-step-text" }, view.step.description) : null,
          )
        : null,
      ...view.fields.map((f) => control(view, f)),
      consent,
      ...passOn,
      h(
        "div",
        { className: "enid-form-actions" },
        h(
          "button",
          { type: "submit", name: "_action", value: "next", className: "enid-button enid-variant-primary" },
          view.final ? view.submitLabel : "Next",
        ),
        h(
          "button",
          { type: "submit", name: "_action", value: "save", formNoValidate: true, className: "enid-button enid-variant-ghost" },
          "Save for later",
        ),
        view.first
          ? null
          : h(
              "button",
              { type: "submit", name: "_action", value: "back", formNoValidate: true, className: "enid-button enid-variant-secondary" },
              "Back",
            ),
      ),
    ),
  );
}

/** A form that creates or changes one of the visitor's own records (Track A2): every field on one page. */
export interface RecordFormView {
  formId: string;
  /** Where it posts: /_enid/records/create or /_enid/records/update. */
  action: string;
  csrf: string;
  mode: "create" | "update";
  /** create: the idempotency key of this visitor's submission. */
  key?: string;
  /** update: the record it changes. */
  recordId?: string;
  title?: string;
  fields: FieldView[];
  submitLabel: string;
  /** Where to go after it is saved. */
  returnPath: string;
}

export function renderRecordForm(view: RecordFormView): ReactNode {
  const hidden = (name: string, value: string) => h("input", { type: "hidden", name, value, key: name });
  const asForm = { formId: view.formId } as FormView;
  return h(
    "div",
    { className: "enid-form enid-record-form", id: `enid-form-${view.formId}` },
    view.title ? h("h2", { className: "enid-form-title" }, view.title) : null,
    h(
      "form",
      { method: "post", action: view.action, className: "enid-form-body" },
      hidden("csrf", view.csrf),
      hidden("_form", view.formId),
      view.key ? hidden("_key", view.key) : null,
      view.recordId ? hidden("id", view.recordId) : null,
      hidden("_return", view.returnPath),
      ...view.fields.map((f) => control(asForm, f)),
      h(
        "div",
        { className: "enid-form-actions" },
        h("button", { type: "submit", className: "enid-button enid-variant-primary" }, view.submitLabel),
      ),
    ),
  );
}
