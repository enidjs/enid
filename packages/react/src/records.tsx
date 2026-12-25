/**
 * Pages that show and change data (Track A, A2): list@1 and record@1, and the markup of a
 * record's archive button.
 *
 * list@1 shows the signed-in visitor's own records of a collection; record@1 shows one of them,
 * the one the route's parameter names ({ "$param": "id" }). Props are strict schemas: a collection
 * name, field bindings ({ "$field": "title" }), a link pattern ("/todos/:id"). No code runs and no
 * expression is evaluated; the host reads the records and passes plain views to the render
 * functions here. Outside a host that serves records, they show a notice.
 *
 * Every value from a record is visitor input: it is rendered only as a text node or an escaped
 * attribute (threat T-05, rule 12). Links are built by the host from the pattern and a record id
 * that matched PARAM_VALUE, so a record cannot supply a URL.
 */
import { createElement, type ReactNode } from "react";
import { z } from "zod";
import {
  CollectionNameSchema,
  defineComponent,
  FieldBinding,
  FieldNameSchema,
  ParamBinding,
  PlainText,
  RecordLink,
  type FieldSpec,
} from "@enidjs/core";

const h = createElement;

const WhereValue = z.union([z.string().max(200), z.number().finite(), z.boolean(), ParamBinding]);

/** list@1: the visitor's own records of a collection. */
export const list = defineComponent({
  id: "list",
  version: 1,
  props: z.object({
    collection: CollectionNameSchema,
    /** Only the signed-in visitor's own records. Required, so a future list of everyone's is a visible change. */
    mine: z.literal(true),
    /** The text of each item. */
    primary: FieldBinding,
    /** Shown under it, at most four. */
    secondary: z.array(FieldBinding).max(4).optional(),
    /** Each item links here, its :id the record's id. */
    link: RecordLink.optional(),
    /**
     * Only records whose fields equal these values (non-personal fields only). { "$param": "id" } is
     * the route's parameter: a ticket's page lists the replies whose ticket it is.
     */
    where: z
      .record(FieldNameSchema, WhereValue)
      .refine((w) => Object.keys(w).length <= 8, "At most 8 conditions.")
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
    title: PlainText(200).optional(),
    /** Shown when there are no records. */
    empty: PlainText(200).optional(),
  }),
  render: () => notice("list", "This list is not available here."),
});

/** record@1: one of the visitor's own records, the one the route's parameter names. */
export const record = defineComponent({
  id: "record",
  version: 1,
  props: z.object({
    collection: CollectionNameSchema,
    /** Which record: { "$param": "id" }. */
    id: ParamBinding,
    /** A field shown as the heading. */
    title: FieldBinding.optional(),
    fields: z
      .array(z.object({ field: FieldNameSchema, label: PlainText(200).optional() }).strict())
      .min(1)
      .max(20),
    /** Shown when the record is not the visitor's, or does not exist. */
    missing: PlainText(200).optional(),
  }),
  render: () => notice("record", "This record is not available here."),
});

function notice(kind: string, text: string): ReactNode {
  return h("div", { className: `enid-${kind} enid-${kind}-unavailable` }, h("p", { className: "enid-text" }, text));
}

/** Why the host shows a notice in place of records: sign in first, or not available. */
export type RecordsBlocked = { kind: "signin"; signInUrl: string | null } | { kind: "unavailable"; text: string };

/** A notice in place of a list, a record, a form, or a button. */
export function renderRecordsBlocked(kind: "list" | "record" | "form" | "button", blocked: RecordsBlocked): ReactNode {
  if (blocked.kind === "unavailable")
    return h("div", { className: `enid-${kind} enid-records-blocked` }, h("p", { className: "enid-text" }, blocked.text));
  return h(
    "div",
    { className: `enid-${kind} enid-records-signin` },
    h(
      "p",
      { className: "enid-text" },
      blocked.signInUrl ? h("a", { href: blocked.signInUrl, className: "enid-link" }, "Sign in") : "Sign in",
      " to see your own.",
    ),
  );
}

export interface RecordListView {
  collection: string;
  title?: string;
  items: { id: string; href: string | null; primary: string; secondary: string[] }[];
  empty: string;
}

/** The visitor's records as a list. Every value is a text node; every href was built by the host. */
export function renderRecordList(view: RecordListView): ReactNode {
  return h(
    "div",
    { className: "enid-list", "data-collection": view.collection },
    view.title ? h("h2", { className: "enid-list-title" }, view.title) : null,
    view.items.length === 0
      ? h("p", { className: "enid-text enid-list-empty" }, view.empty)
      : h(
          "ul",
          { className: "enid-list-items" },
          ...view.items.map((item) =>
            h(
              "li",
              { key: item.id, className: "enid-list-item", "data-record": item.id },
              item.href
                ? h("a", { href: item.href, className: "enid-link enid-list-primary" }, item.primary)
                : h("span", { className: "enid-list-primary" }, item.primary),
              ...item.secondary.map((s, i) => h("span", { key: i, className: "enid-list-secondary" }, s)),
            ),
          ),
        ),
  );
}

export interface RecordDetailView {
  collection: string;
  id: string;
  title: string | null;
  fields: { label: string; value: string }[];
}

/** One record as a description list, or the missing notice. */
export function renderRecordDetail(view: RecordDetailView | { missing: string }): ReactNode {
  if ("missing" in view)
    return h("div", { className: "enid-record enid-record-missing" }, h("p", { className: "enid-text" }, view.missing));
  return h(
    "div",
    { className: "enid-record", "data-collection": view.collection, "data-record": view.id },
    view.title !== null ? h("h2", { className: "enid-record-title" }, view.title) : null,
    h(
      "dl",
      { className: "enid-record-fields" },
      ...view.fields.flatMap((f, i) => [
        h("dt", { key: `t${i}`, className: "enid-record-label" }, f.label),
        h("dd", { key: `d${i}`, className: "enid-record-value" }, f.value),
      ]),
    ),
  );
}

export interface ArchiveButtonView {
  action: string;
  csrf: string;
  collection: string;
  recordId: string;
  returnPath: string;
  label: string;
  variant: "primary" | "secondary" | "ghost";
  size: "sm" | "md" | "lg";
}

/** A button that archives one record: a plain form post, no script. */
export function renderArchiveButton(view: ArchiveButtonView): ReactNode {
  const hidden = (name: string, value: string) => h("input", { type: "hidden", name, value, key: name });
  return h(
    "form",
    { method: "post", action: view.action, className: "enid-record-archive" },
    hidden("csrf", view.csrf),
    hidden("collection", view.collection),
    hidden("id", view.recordId),
    hidden("_return", view.returnPath),
    h("button", { type: "submit", className: `enid-button enid-variant-${view.variant} enid-size-${view.size}` }, view.label),
  );
}

/**
 * A value as text: "Yes" or "No" for a boolean, the number, the label of a choice as the form shows
 * it, or the text itself. A stored choice that is no longer an option is shown as stored.
 */
export function recordValueText(
  v: unknown,
  field?: Pick<FieldSpec, "type"> & { options?: readonly { value: string; label: string }[] },
): string {
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v !== "string") return "";
  return (field?.type === "enum" ? field.options?.find((o) => o.value === v)?.label : undefined) ?? v;
}
