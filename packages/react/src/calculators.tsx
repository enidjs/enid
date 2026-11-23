/**
 * Calculators on pages (BUILD_PLAN M3-4): the calculator@1 primitive and its markup.
 *
 * calculator@1 places a calculator (a `tool` node) on a page: { "tool": "<tool node id>" }. The
 * host computes a CalculatorView on the server from the query string (core calculatorView) and
 * renders it with renderCalculator; outside a host that runs calculators, it shows a notice.
 *
 * - A plain GET form that submits to the page it is on: no JavaScript, and the result has a URL
 *   that can be shared. The inputs are named "<tool id>.<input>", so calculators on one page do
 *   not mix.
 * - Every string from the graph or the visitor is a text node or an escaped attribute value
 *   (threat T-05). The only URL is the page's own path with an #anchor.
 * - Each control sits in its label; errors are tied to their field (aria-describedby). Results
 *   are a status region, so a screen reader announces them.
 */
import { createElement, type ReactNode } from "react";
import { z } from "zod";
import { defineComponent, Id, type CalculatorInputView, type CalculatorView } from "@enidjs/core";

const h = createElement;

/** calculator@1: a calculator node, by id, rendered by the host. */
export const calculator = defineComponent({
  id: "calculator",
  version: 1,
  props: z.object({
    /** The id of a tool (calculator) node in this version. */
    tool: Id,
  }),
  render: (p) =>
    h(
      "div",
      { className: "enid-calc enid-calc-unavailable", id: `enid-calc-${p.tool}` },
      h("p", { className: "enid-text" }, "This calculator is not available here."),
    ),
});

const domId = (s: string) => s.replace(/[^A-Za-z0-9_:.-]/g, "-");

function control(view: CalculatorView, f: CalculatorInputView): ReactNode {
  const id = domId(`enid-calc-${view.toolId}-${f.name}`);
  const describedBy = [f.help ? `${id}-help` : "", f.error ? `${id}-error` : ""].filter(Boolean).join(" ");
  const common = {
    id,
    name: f.param,
    ...(f.error ? { "aria-invalid": "true" as const } : {}),
    ...(describedBy ? { "aria-describedby": describedBy } : {}),
  };
  const help = f.help ? h("span", { className: "enid-input-help", id: `${id}-help` }, f.help) : null;
  const error = f.error ? h("span", { className: "enid-form-error", id: `${id}-error` }, f.error) : null;
  const label = h("span", { className: "enid-input-label" }, f.label);

  if (f.type === "boolean") {
    return h(
      "div",
      { className: "enid-check", key: f.name },
      h("input", { ...common, type: "checkbox", value: "on", defaultChecked: f.value === "on", className: "enid-check-control" }),
      h("label", { htmlFor: id }, label),
      help,
      error,
    );
  }
  const input =
    f.type === "enum"
      ? h(
          "select",
          { ...common, className: "enid-input-control", defaultValue: f.value, required: true },
          ...(f.options ?? []).map((o) => h("option", { key: o.value, value: o.value }, o.label)),
        )
      : h("input", {
          ...common,
          type: "number",
          className: "enid-input-control",
          defaultValue: f.value,
          required: true,
          step: f.step ?? "any",
          ...(f.min !== undefined ? { min: f.min } : {}),
          ...(f.max !== undefined ? { max: f.max } : {}),
        });
  const boxed =
    f.prefix || f.suffix
      ? h(
          "span",
          { className: "enid-calc-affix" },
          f.prefix ? h("span", { className: "enid-calc-prefix", "aria-hidden": "true" }, f.prefix) : null,
          input,
          f.suffix ? h("span", { className: "enid-calc-suffix", "aria-hidden": "true" }, f.suffix) : null,
        )
      : input;
  return h("div", { className: "enid-input", key: f.name }, h("label", { htmlFor: id }, label), boxed, help, error);
}

/** A calculator and its results, as plain HTML. returnPath is the page it is on. */
export function renderCalculator(view: CalculatorView, returnPath: string): ReactNode {
  const id = domId(`enid-calc-${view.toolId}`);
  return h(
    "div",
    { className: "enid-calc", id },
    view.title ? h("h2", { className: "enid-form-title" }, view.title) : null,
    view.description ? h("p", { className: "enid-form-step-text" }, view.description) : null,
    h(
      "form",
      { method: "get", action: `${returnPath}#${id}`, className: "enid-form-body" },
      ...view.inputs.map((f) => control(view, f)),
      h(
        "div",
        { className: "enid-form-actions" },
        h("button", { type: "submit", className: "enid-button enid-variant-primary" }, view.submitLabel),
      ),
    ),
    h(
      "div",
      { className: "enid-calc-results", role: "status" },
      view.error ? h("p", { className: "enid-form-error" }, view.error) : null,
      ...(view.results ?? []).map((r) =>
        h(
          "p",
          { className: "enid-calc-result", key: r.name },
          h("span", { className: "enid-calc-label" }, r.label),
          h("strong", { className: "enid-calc-value" }, r.display),
          r.help ? h("span", { className: "enid-input-help" }, r.help) : null,
        ),
      ),
    ),
  );
}
