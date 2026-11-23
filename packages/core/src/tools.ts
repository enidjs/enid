/**
 * Calculators: `tool` nodes (BUILD_PLAN M3-4; SPEC §4 rung 3, §15).
 *
 * A calculator is data: typed inputs, outputs computed by formulas in the expression language
 * (expr.ts), and test vectors. Every version's calculators are compiled and checked before they
 * can be published or served: each formula parses and type-checks against the inputs and the
 * outputs above it, and every test vector gives exactly what it expects. A calculator with a
 * failing vector is a finding, so a broken formula never reaches a visitor.
 *
 *   {
 *     "title": "Loan payment",
 *     "inputs": {
 *       "amount": { "type": "number", "label": "Amount", "min": 1000, "max": 2000000, "default": 250000, "prefix": "$" },
 *       "rate":   { "type": "number", "label": "Rate", "min": 0.1, "max": 20, "step": 0.01, "default": 6.5, "suffix": "%" },
 *       "years":  { "type": "enum", "label": "Term", "options": [{ "value": "15", "label": "15 years" }, { "value": "30", "label": "30 years" }], "default": "30" }
 *     },
 *     "outputs": [
 *       { "name": "months", "label": "Payments", "formula": "if(years == \"15\", 180, 360)", "hidden": true },
 *       { "name": "r", "label": "Monthly rate", "formula": "rate / 100 / 12", "hidden": true },
 *       { "name": "payment", "label": "Monthly payment", "formula": "round(amount * r / (1 - (1 + r) ^ -months), 2)", "format": { "style": "currency", "currency": "USD" } }
 *     ],
 *     "tests": [{ "inputs": { "amount": 200000, "rate": 6.5, "years": "30" }, "expect": { "payment": 1264.14 } }]
 *   }
 *
 * Numbers are compared and shown at the output's decimal places (default 2). Visitor input is
 * parsed with the same rules as test inputs, so a vector proves what a visitor will get.
 */
import { z } from "zod";
import { PlainText } from "./components";
import type { Finding, Id, NodeType } from "./contracts";
import { checkExpr, evaluate, EXPR_FUNCTIONS, EXPR_LIMITS, parseExpr, RESERVED, type Expr, type ExprType, type Value } from "./expr";

/** The component that places a calculator on a page: { "tool": "<tool node id>" }. */
export const CALCULATOR_COMPONENT = "calculator@1";

const FUNCTION_NAMES = new Set(EXPR_FUNCTIONS.map((f) => f.name));
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** Why a name cannot name an input or an output, or null. */
const nameProblem = (n: string) =>
  !NAME.test(n)
    ? `"${n}": names start with a lowercase letter, then lowercase letters, digits, and _ (at most 40).`
    : RESERVED.has(n) || FUNCTION_NAMES.has(n)
      ? `"${n}" is a word of the formula language. Choose another name.`
      : null;
const ToolName = z.string().superRefine((n, ctx) => {
  const problem = nameProblem(n);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});
const Num = z.number().finite();
const OptionValue = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, "Option values are letters, digits, _, . and -.");
const common = { label: PlainText(120).min(1), help: PlainText(300).optional() };

export const ToolInput = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("number"),
      ...common,
      min: Num.optional(),
      max: Num.optional(),
      step: Num.positive().optional(),
      integer: z.boolean().optional(),
      default: Num.optional(),
      /** Shown before and after the box, e.g. "$" and "%". */
      prefix: PlainText(8).optional(),
      suffix: PlainText(16).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("enum"),
      ...common,
      options: z
        .array(z.object({ value: OptionValue, label: PlainText(120).min(1) }).strict())
        .min(1)
        .max(30),
      default: OptionValue.optional(),
    })
    .strict(),
  z.object({ type: z.literal("boolean"), ...common, default: z.boolean().optional() }).strict(),
]);
export type ToolInput = z.infer<typeof ToolInput>;

export const OutputFormat = z
  .object({
    style: z.enum(["number", "currency", "percent"]),
    /** Decimal places shown, and compared in tests. Default 2. A percent's places are of the percentage. */
    places: z.number().int().min(0).max(6).optional(),
    /** ISO 4217, for style currency. */
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
  })
  .strict();
export type OutputFormat = z.infer<typeof OutputFormat>;

export const ToolOutput = z
  .object({
    name: ToolName,
    ...common,
    /** In the expression language; may use the inputs and the outputs above it. */
    formula: z.string().min(1).max(EXPR_LIMITS.source),
    format: OutputFormat.optional(),
    /** A step of the calculation: computed and tested, not shown. */
    hidden: z.boolean().optional(),
  })
  .strict();

const Scalar = z.union([z.number().finite(), z.string().max(200), z.boolean()]);
export const ToolTest = z
  .object({
    name: PlainText(120).optional(),
    inputs: z.record(z.string(), Scalar),
    expect: z.record(z.string(), Scalar).refine((e) => Object.keys(e).length > 0, "A test expects at least one output."),
  })
  .strict();

export const ToolData = z
  .object({
    title: PlainText(120).optional(),
    description: PlainText(500).optional(),
    submitLabel: PlainText(40).optional(),
    inputs: z.record(z.string(), ToolInput).superRefine((inputs, ctx) => {
      const names = Object.keys(inputs);
      if (names.length < 1 || names.length > 16) ctx.addIssue({ code: "custom", message: "A calculator has 1 to 16 inputs." });
      for (const n of names) {
        const problem = nameProblem(n);
        if (problem) ctx.addIssue({ code: "custom", message: problem, path: [n] });
      }
    }),
    outputs: z.array(ToolOutput).min(1).max(16),
    /** Test vectors: at least one; each must pass before the calculator is published. */
    tests: z.array(ToolTest).min(1).max(50),
  })
  .strict();
export type ToolData = z.infer<typeof ToolData>;

export interface CompiledOutput {
  name: string;
  label: string;
  help?: string;
  expr: Expr;
  type: ExprType;
  format?: OutputFormat;
  hidden: boolean;
}
export interface CompiledTool {
  id: Id;
  data: ToolData;
  outputs: CompiledOutput[];
}

export interface OutputResult {
  name: string;
  label: string;
  help?: string;
  value: Value;
  /** The value as a visitor sees it. */
  display: string;
  hidden: boolean;
}
export type ToolRun = { ok: true; outputs: OutputResult[] } | { ok: false; output: string; error: string };

/* ------------------------------------------------------------------------------------------ */
/* Inputs                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const NUMBER_TEXT = /^[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

/**
 * Parses one input, from a visitor's text (a query string) or a test vector's value, with the
 * same rules: numbers within min and max (whole if integer), enum values from the options.
 * An empty input takes its default; with none, it is an error.
 */
export function parseToolInput(
  spec: ToolInput,
  raw: string | number | boolean | undefined,
): { ok: true; value: Value } | { ok: false; error: string } {
  if (spec.type === "boolean") {
    if (raw === undefined || raw === "") return { ok: true, value: spec.default ?? false };
    if (typeof raw === "boolean") return { ok: true, value: raw };
    return raw === "on" || raw === "true"
      ? { ok: true, value: true }
      : raw === "false"
        ? { ok: true, value: false }
        : { ok: false, error: "Tick the box, or leave it." };
  }
  if (spec.type === "enum") {
    if (raw === undefined || raw === "")
      return spec.default !== undefined ? { ok: true, value: spec.default } : { ok: false, error: "Choose one of the options." };
    const v = String(raw);
    return spec.options.some((o) => o.value === v) ? { ok: true, value: v } : { ok: false, error: "Choose one of the options." };
  }
  let n: number;
  if (raw === undefined || raw === "") {
    if (spec.default === undefined) return { ok: false, error: "Enter a number." };
    n = spec.default;
  } else if (typeof raw === "number") n = raw;
  else if (typeof raw === "string") {
    const text = raw.trim().replace(/^\$/, "");
    if (text.length > 32 || !NUMBER_TEXT.test(text)) return { ok: false, error: "Enter a number, like 1250 or 1,250.50." };
    n = Number(text.replace(/,/g, ""));
  } else return { ok: false, error: "Enter a number." };
  if (!Number.isFinite(n)) return { ok: false, error: "Enter a smaller number." };
  if (spec.integer && !Number.isInteger(n)) return { ok: false, error: "Enter a whole number." };
  if (spec.min !== undefined && n < spec.min) return { ok: false, error: `Enter ${fmt(spec.min)} or more.` };
  if (spec.max !== undefined && n > spec.max) return { ok: false, error: `Enter ${fmt(spec.max)} or less.` };
  return { ok: true, value: n === 0 ? 0 : n };
}
const fmt = (n: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 }).format(n);

/* ------------------------------------------------------------------------------------------ */
/* Outputs                                                                                    */
/* ------------------------------------------------------------------------------------------ */

const placesOf = (o: { format?: OutputFormat }) => o.format?.places ?? 2;
/** A number at an output's places, as compared in tests. */
const atPlaces = (n: number, o: { format?: OutputFormat }) => {
  const places = placesOf(o) + (o.format?.style === "percent" ? 2 : 0);
  const f = 10 ** places;
  const r = (Math.sign(n) * Math.round(Math.abs(n) * f * (1 + Number.EPSILON * 8))) / f;
  return r === 0 ? 0 : r;
};

/** A value as a visitor sees it. Formatting is fixed to en-US so that results are deterministic. */
export function formatOutput(value: Value, format?: OutputFormat): string {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string") return value;
  const places = format?.places ?? 2;
  const style = format?.style ?? "number";
  if (style === "currency")
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: format?.currency ?? "USD",
      minimumFractionDigits: places,
      maximumFractionDigits: places,
    }).format(value);
  if (style === "percent")
    return new Intl.NumberFormat("en-US", { style: "percent", minimumFractionDigits: 0, maximumFractionDigits: places }).format(value);
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: places }).format(value);
}

/** Runs a compiled calculator on parsed inputs. The outputs share one step budget. */
export function runTool(tool: CompiledTool, inputs: ReadonlyMap<string, Value>): ToolRun {
  const values = new Map(inputs);
  const budget = { steps: EXPR_LIMITS.steps };
  const outputs: OutputResult[] = [];
  for (const o of tool.outputs) {
    const r = evaluate(o.expr, values, budget);
    if (!r.ok) return { ok: false, output: o.name, error: r.error };
    values.set(o.name, r.value);
    outputs.push({
      name: o.name,
      label: o.label,
      ...(o.help ? { help: o.help } : {}),
      value: r.value,
      display: formatOutput(r.value, o.format),
      hidden: o.hidden,
    });
  }
  return { ok: true, outputs };
}

/* ------------------------------------------------------------------------------------------ */
/* Compiling and checking a version's calculators                                             */
/* ------------------------------------------------------------------------------------------ */

export interface ToolSet {
  tools: Map<Id, CompiledTool>;
  findings: Finding[];
}

const show = (v: Value) => JSON.stringify(v);

/** Compiles one calculator and runs its test vectors. Findings say what to change. */
export function compileTool(id: Id, raw: unknown): { tool: CompiledTool | null; findings: Finding[] } {
  const findings: Finding[] = [];
  const add = (code: string, message: string) => {
    if (findings.length < 20) findings.push({ level: "error", step: "structural", code, message, nodeId: id });
  };
  const p = ToolData.safeParse(raw);
  if (!p.success) {
    for (const i of p.error.issues.slice(0, 5))
      add("tool.invalid", `Calculator "${id}" ${i.path.length ? i.path.join(".") : "(data)"}: ${i.message}`);
    return { tool: null, findings };
  }
  const data = p.data;
  const scope = new Map<string, ExprType>();
  for (const [name, spec] of Object.entries(data.inputs)) {
    scope.set(name, spec.type === "number" ? "number" : spec.type === "enum" ? "string" : "boolean");
    if (spec.type === "number") {
      if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max)
        add("tool.invalid", `Calculator "${id}" input "${name}": min is above max.`);
      if (spec.default !== undefined) {
        const d = parseToolInput({ ...spec, default: undefined }, spec.default);
        if (!d.ok) add("tool.invalid", `Calculator "${id}" input "${name}": the default ${fmt(spec.default)} is not allowed: ${d.error}`);
      }
    }
    if (spec.type === "enum") {
      if (new Set(spec.options.map((o) => o.value)).size !== spec.options.length)
        add("tool.invalid", `Calculator "${id}" input "${name}": option values repeat.`);
      if (spec.default !== undefined && !spec.options.some((o) => o.value === spec.default))
        add("tool.invalid", `Calculator "${id}" input "${name}": the default "${spec.default}" is not one of the options.`);
    }
  }
  const outputs: CompiledOutput[] = [];
  for (const o of data.outputs) {
    if (scope.has(o.name)) {
      add("tool.invalid", `Calculator "${id}" output "${o.name}": an input or an output above already has this name.`);
      continue;
    }
    const parsed = parseExpr(o.formula);
    if (!parsed.ok) {
      add("tool.formula", `Calculator "${id}" output "${o.name}", at character ${parsed.at + 1} of its formula: ${parsed.error}`);
      continue;
    }
    const checked = checkExpr(parsed.expr, scope);
    if (!checked.ok) {
      add("tool.formula", `Calculator "${id}" output "${o.name}", at character ${checked.at + 1} of its formula: ${checked.error}`);
      continue;
    }
    if (o.format && checked.type !== "number")
      add(
        "tool.invalid",
        `Calculator "${id}" output "${o.name}" is ${checked.type === "boolean" ? "true/false" : "text"}, so it takes no number format. Remove "format".`,
      );
    scope.set(o.name, checked.type);
    outputs.push({
      name: o.name,
      label: o.label,
      ...(o.help ? { help: o.help } : {}),
      expr: parsed.expr,
      type: checked.type,
      ...(o.format ? { format: o.format } : {}),
      hidden: o.hidden ?? false,
    });
  }
  if (!data.outputs.some((o) => !o.hidden))
    add("tool.invalid", `Calculator "${id}" shows no output: at least one output must not be hidden.`);
  if (findings.length) return { tool: null, findings };

  const tool: CompiledTool = { id, data, outputs };
  for (const [i, t] of data.tests.entries()) {
    const label = `test ${t.name ? `"${t.name}"` : i + 1}`;
    const values = new Map<string, Value>();
    let ok = true;
    for (const k of Object.keys(t.inputs))
      if (!Object.hasOwn(data.inputs, k)) {
        add("tool.test", `Calculator "${id}" ${label}: there is no input "${k}".`);
        ok = false;
      }
    for (const [name, spec] of Object.entries(data.inputs)) {
      const v = parseToolInput(spec, Object.hasOwn(t.inputs, name) ? t.inputs[name] : undefined);
      if (!v.ok) {
        add("tool.test", `Calculator "${id}" ${label}: input "${name}": ${v.error}`);
        ok = false;
      } else values.set(name, v.value);
    }
    if (!ok) continue;
    const run = runTool(tool, values);
    if (!run.ok) {
      add("tool.test", `Calculator "${id}" ${label}: output "${run.output}" fails: ${run.error}`);
      continue;
    }
    for (const [name, expected] of Object.entries(t.expect)) {
      const o = outputs.find((x) => x.name === name);
      const got = run.outputs.find((x) => x.name === name);
      if (!o || !got) {
        add("tool.test", `Calculator "${id}" ${label} expects "${name}", which is not an output.`);
        continue;
      }
      const same =
        typeof expected === "number" && typeof got.value === "number"
          ? atPlaces(expected, o) === atPlaces(got.value, o)
          : expected === got.value;
      if (!same)
        add(
          "tool.test",
          `Calculator "${id}" ${label}: "${name}" is ${show(typeof got.value === "number" ? atPlaces(got.value, o) : got.value)}, expected ${show(expected)}. Fix the formula, or the test if the formula is right.`,
        );
    }
  }
  return findings.length ? { tool: null, findings } : { tool, findings };
}

/** Compiles every calculator of a version. At most 50 findings. */
export function buildTools(nodes: readonly { id: Id; type: NodeType; data: unknown }[]): ToolSet {
  const tools = new Map<Id, CompiledTool>();
  const findings: Finding[] = [];
  for (const n of [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (n.type !== "tool") continue;
    const c = compileTool(n.id, n.data);
    if (c.tool) tools.set(n.id, c.tool);
    findings.push(...c.findings);
    if (findings.length >= 50) break;
  }
  return { tools, findings: findings.slice(0, 50) };
}

/* ------------------------------------------------------------------------------------------ */
/* On pages                                                                                   */
/* ------------------------------------------------------------------------------------------ */

type Slots =
  | Readonly<
      Record<string, readonly { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, unknown[]> }[]>
    >
  | undefined;

/** Every calculator a tree places, with the instance that places it. */
export function calculatorRefs(slots: Slots): { instanceId: string; toolId: string }[] {
  const out: { instanceId: string; toolId: string }[] = [];
  const visit = (list: readonly unknown[]) => {
    for (const raw of list) {
      const inst = raw as { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, unknown[]> };
      if (inst.component === CALCULATOR_COMPONENT && typeof inst.props.tool === "string")
        out.push({ instanceId: inst.id, toolId: inst.props.tool });
      for (const children of Object.values(inst.slots ?? {})) visit(children);
    }
  };
  for (const list of Object.values(slots ?? {})) visit(list);
  return out;
}

/** A finding for each calculator a page places that the version does not have (valid). */
export function missingTools(pageId: Id, slots: Slots, tools: ReadonlyMap<Id, unknown>): Finding[] {
  return calculatorRefs(slots)
    .filter((r) => !tools.has(r.toolId))
    .map((r) => ({
      level: "error" as const,
      step: "structural" as const,
      code: "tool.unknown",
      message: `Instance "${r.instanceId}" places calculator "${r.toolId}", which is not a valid calculator in this version. Create it, or point "tool" at an existing one.`,
      nodeId: pageId,
      instanceId: r.instanceId,
    }));
}

/* ------------------------------------------------------------------------------------------ */
/* What a visitor sees                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface CalculatorInputView {
  name: string;
  /** The query parameter that carries it. */
  param: string;
  type: ToolInput["type"];
  label: string;
  help?: string;
  /** As the visitor entered it, or the default. */
  value: string;
  error?: string;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  prefix?: string;
  suffix?: string;
}

export interface CalculatorView {
  toolId: Id;
  title?: string;
  description?: string;
  submitLabel: string;
  inputs: CalculatorInputView[];
  /** The shown outputs, or null until every input has a value. */
  results: { name: string; label: string; help?: string; display: string }[] | null;
  /** Why there are no results, when the inputs were filled in but the calculation failed. */
  error: string | null;
}

/** The query parameter of an input: the calculator's id and the input's name. */
export const calculatorParam = (toolId: Id, name: string) => `${toolId}.${name}`;

/**
 * A calculator for a visitor, from the query string (a plain GET form, no JavaScript). The
 * results are computed when every input has a value: entered, or its default.
 */
export function calculatorView(tool: CompiledTool, query: (param: string) => string | undefined): CalculatorView {
  const inputs: CalculatorInputView[] = [];
  const values = new Map<string, Value>();
  let complete = true;
  // Submitted: some input is in the query. An unticked box is then absent, which means false.
  const entered = Object.keys(tool.data.inputs).some((name) => query(calculatorParam(tool.id, name)) !== undefined);
  for (const [name, spec] of Object.entries(tool.data.inputs)) {
    const param = calculatorParam(tool.id, name);
    const given = query(param);
    const raw = given === undefined && entered && spec.type === "boolean" ? "false" : given;
    const parsed = parseToolInput(spec, raw?.slice(0, 64));
    if (parsed.ok) values.set(name, parsed.value);
    else complete = false;
    const shown =
      spec.type === "boolean"
        ? (parsed.ok ? parsed.value : false)
          ? "on"
          : ""
        : given !== undefined
          ? given.slice(0, 64)
          : spec.default === undefined
            ? ""
            : String(spec.default);
    inputs.push({
      name,
      param,
      type: spec.type,
      label: spec.label,
      ...(spec.help ? { help: spec.help } : {}),
      value: shown,
      ...(!parsed.ok && entered ? { error: parsed.error } : {}),
      ...(spec.type === "enum" ? { options: spec.options.map((o) => ({ ...o })) } : {}),
      ...(spec.type === "number"
        ? {
            ...(spec.min !== undefined ? { min: spec.min } : {}),
            ...(spec.max !== undefined ? { max: spec.max } : {}),
            ...(spec.step !== undefined ? { step: spec.step } : {}),
            ...(spec.prefix ? { prefix: spec.prefix } : {}),
            ...(spec.suffix ? { suffix: spec.suffix } : {}),
          }
        : {}),
    });
  }
  let results: CalculatorView["results"] = null;
  let error: string | null = null;
  if (complete) {
    const run = runTool(tool, values);
    if (run.ok)
      results = run.outputs
        .filter((o) => !o.hidden)
        .map((o) => ({ name: o.name, label: o.label, ...(o.help ? { help: o.help } : {}), display: o.display }));
    else error = "These values cannot be calculated. Check them and try again.";
  }
  return {
    toolId: tool.id,
    ...(tool.data.title ? { title: tool.data.title } : {}),
    ...(tool.data.description ? { description: tool.data.description } : {}),
    submitLabel: tool.data.submitLabel ?? "Calculate",
    inputs,
    results,
    error,
  };
}
