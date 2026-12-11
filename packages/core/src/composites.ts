/**
 * Composite components (BUILD_PLAN M3-1; SPEC §4, §6 rung 5, §7; threat T-05).
 *
 * A composite is a named, versioned tree of primitives and other components, stored as data in a
 * `component` node, with its own typed props. To pages, agents, and validation it is a component
 * like any coded one: it is referenced as "name@version", its props are checked against its
 * schema, and an unknown prop or slot is refused.
 *
 * Data: { name, version, description?, props: { [name]: PropSpec }, accepts?: [slot names],
 *         slots: { root: [instances] } }
 * - Inside the tree, a prop value { "$prop": "title" } binds to the composite's prop `title`.
 * - An `outlet@1` instance ({ slot: "children" }) is where the caller's children for that slot go.
 *
 * Prop types are a closed list (text with a maximum, url, image, enum, boolean, number, richtext);
 * none accepts HTML. buildComposites checks a whole set of composites at once:
 * - the data schema, a name that no coded component or other composite has, no cycles, at most
 *   MAX_COMPOSITE_DEPTH composites nested in one another;
 * - every binding against the prop it fills: the binding's type is tried with its boundary values
 *   (the longest text, each enum option, min and max, left out when optional), and the target
 *   prop's own schema must accept each one, so a value valid for the composite is valid for what
 *   it renders;
 * - the tree with each binding filled in, against the registry.
 * A composite that fails is left out of the registry, so a page using it fails validation, not
 * rendering (SPEC §7). Rendering expands composites before anything renders (react/render.tsx).
 */
import { z } from "zod";
import type { ComponentDef, Finding, Id, Instance, NodeType } from "./contracts";
import { ImageUrl, PlainText, SafeUrl, validateTree, type HostProvides, type Registry, type ScannedNode } from "./components";
import { buildForms, missingForms } from "./forms";
import { buildTools, missingTools } from "./tools";
import { TREE_FIELD, TREE_TYPES } from "./graph";
import { RichText } from "./richtext";
import { AgentInstall } from "./runs";

/** The one slot of a composite's own tree. */
export const COMPOSITE_ROOT = "root";
/** Where a caller's children go inside a composite. Valid only inside a composite's tree. */
export const OUTLET = "outlet@1";
/** Composites nested inside composites, at most. */
export const MAX_COMPOSITE_DEPTH = 8;
const MAX_FINDINGS = 50;
const MAX_PROPS = 32;

/* ------------------------------------------------------------------------------------------ */
/* Prop types                                                                                 */
/* ------------------------------------------------------------------------------------------ */

const PropName = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9]{0,31}$/, "Prop names start with a lowercase letter, then letters and digits (at most 32).");
const SlotName = z.string().regex(/^[a-z][a-zA-Z0-9]{0,31}$/, "Slot names start with a lowercase letter, then letters and digits.");
const EnumOption = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "Options are lowercase letters, digits, and dashes (at most 32).");
const common = { optional: z.boolean().optional(), description: PlainText(200).optional() };

export const PropSpec = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      max: z.number().int().min(1).max(10_000).optional(),
      default: PlainText(10_000).optional(),
      ...common,
    })
    .strict(),
  z.object({ type: z.literal("url"), default: SafeUrl.optional(), ...common }).strict(),
  z.object({ type: z.literal("image"), default: ImageUrl.optional(), ...common }).strict(),
  z.object({ type: z.literal("enum"), options: z.array(EnumOption).min(1).max(30), default: EnumOption.optional(), ...common }).strict(),
  z.object({ type: z.literal("boolean"), default: z.boolean().optional(), ...common }).strict(),
  z
    .object({
      type: z.literal("number"),
      min: z.number().finite(),
      max: z.number().finite(),
      integer: z.boolean().optional(),
      default: z.number().finite().optional(),
      ...common,
    })
    .strict(),
  z.object({ type: z.literal("richtext"), ...common }).strict(),
]);
export type PropSpec = z.infer<typeof PropSpec>;

const DEFAULT_TEXT_MAX = 500;

/** Why a prop's own declaration does not hold together, or null. */
function specProblem(spec: PropSpec): string | null {
  if (spec.type === "text" && spec.default !== undefined && spec.default.length > (spec.max ?? DEFAULT_TEXT_MAX))
    return `its default is longer than its max (${spec.max ?? DEFAULT_TEXT_MAX})`;
  if (spec.type === "enum") {
    if (new Set(spec.options).size !== spec.options.length) return "its options repeat";
    if (spec.default !== undefined && !spec.options.includes(spec.default))
      return `its default "${spec.default}" is not one of its options`;
  }
  if (spec.type === "number") {
    if (spec.min > spec.max) return "its min is above its max";
    if (spec.default !== undefined && (spec.default < spec.min || spec.default > spec.max)) return "its default is outside min..max";
    if (spec.integer && spec.default !== undefined && !Number.isInteger(spec.default)) return "its default is not a whole number";
  }
  return null;
}

/** The zod schema for one declared prop. */
export function propSchema(spec: PropSpec): z.ZodType {
  let s: z.ZodType;
  switch (spec.type) {
    case "text":
      s = PlainText(spec.max ?? DEFAULT_TEXT_MAX);
      break;
    case "url":
      s = SafeUrl;
      break;
    case "image":
      s = ImageUrl;
      break;
    case "enum":
      s = z.enum(spec.options as [string, ...string[]]);
      break;
    case "boolean":
      s = z.boolean();
      break;
    case "number": {
      const n = z.number().min(spec.min).max(spec.max);
      s = spec.integer ? n.int() : n;
      break;
    }
    case "richtext":
      s = RichText;
      break;
  }
  if ("default" in spec && spec.default !== undefined) return s.default(spec.default as never);
  return spec.optional ? s.optional() : s;
}

/** Values a binding of this type can carry: its boundaries, and "left out" when it may be. */
function samples(spec: PropSpec): unknown[] {
  const out: unknown[] = [];
  switch (spec.type) {
    case "text":
      out.push("x", "x".repeat(spec.max ?? DEFAULT_TEXT_MAX));
      break;
    case "url":
      out.push("https://example.com/", "/a-path", "#top", "mailto:someone@example.com", "tel:+15555550100");
      break;
    case "image":
      out.push("/image.png");
      break;
    case "enum":
      out.push(...spec.options);
      break;
    case "boolean":
      out.push(true, false);
      break;
    case "number":
      out.push(spec.min, spec.max);
      // A fraction, when one fits, so a whole-number target refuses a non-integer binding.
      if (!spec.integer && spec.max - spec.min >= 0.5) out.push(spec.min + 0.5);
      break;
    case "richtext":
      out.push({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] });
      break;
  }
  if (spec.optional && !("default" in spec && spec.default !== undefined)) out.push(undefined);
  return out;
}

const show = (v: unknown) => {
  if (v === undefined) return "the value left out";
  if (typeof v === "string" && v.length > 40) return `a ${v.length}-character text`;
  const s = JSON.stringify(v);
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
};
const describeSpec = (spec: PropSpec) =>
  spec.type === "text"
    ? `text up to ${spec.max ?? DEFAULT_TEXT_MAX} characters`
    : spec.type === "enum"
      ? `one of ${spec.options.join(", ")}`
      : spec.type;

/* ------------------------------------------------------------------------------------------ */
/* The node                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export const CompositeData = z
  .object({
    /** The component id pages use, e.g. "marketing.hero". */
    name: z
      .string()
      .max(64)
      .regex(/^[a-z0-9][a-z0-9.-]*$/, 'Use lowercase letters, digits, dots, and dashes, e.g. "marketing.hero".'),
    version: z.number().int().min(1).max(999),
    description: PlainText(500).optional(),
    props: z.record(PropName, PropSpec).refine((p) => Object.keys(p).length <= MAX_PROPS, `At most ${MAX_PROPS} props.`),
    /** Slots a caller may fill; each appears in the tree as an outlet@1 instance. */
    accepts: z.array(SlotName).max(8).optional(),
    [TREE_FIELD]: z.object({ [COMPOSITE_ROOT]: z.array(z.unknown()).min(1) }).strict(),
  })
  .strict();
export type CompositeData = z.infer<typeof CompositeData>;

/** A composite in the registry: a component whose render is its tree, expanded by the renderer. */
export interface CompositeDef extends ComponentDef<unknown> {
  composite: { nodeId: Id; tree: readonly Instance[]; specs: Readonly<Record<string, PropSpec>> };
}
export const isComposite = (def: ComponentDef<unknown> | undefined): def is CompositeDef =>
  def !== undefined && "composite" in def && typeof (def as CompositeDef).composite === "object";

/** A prop value that binds to one of the composite's props: { "$prop": "name" }. */
export function isBinding(v: unknown): v is { $prop: string } {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 1 && keys[0] === "$prop" && typeof (v as { $prop: unknown }).$prop === "string";
}

/**
 * An inner instance's props with each binding replaced by the composite's value. A binding to a
 * value that is left out leaves the prop out.
 */
export function bindProps(props: Readonly<Record<string, unknown>>, values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (!isBinding(v)) out[k] = v;
    else if (Object.hasOwn(values, v.$prop) && values[v.$prop] !== undefined) out[k] = values[v.$prop];
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Building the registry                                                                      */
/* ------------------------------------------------------------------------------------------ */

const neverRendered = () => {
  throw new Error("A composite is expanded into its tree before rendering; it has no render of its own.");
};

/** A registry with extra definitions laid over a base one. */
function layered(base: Registry, extra: ReadonlyMap<string, ComponentDef<unknown>>): Registry {
  return {
    get: (ref) => extra.get(ref) ?? base.get(ref),
    refs: () => [...new Set([...base.refs(), ...extra.keys()])].sort(),
  };
}

function refsIn(list: readonly Instance[], out = new Set<string>()): Set<string> {
  for (const inst of list) {
    out.add(inst.component);
    for (const children of Object.values(inst.slots ?? {})) refsIn(children, out);
  }
  return out;
}

function mapTree(list: readonly Instance[], fn: (inst: Instance) => Instance): Instance[] {
  return list.map((inst) => {
    const next = fn(inst);
    if (!next.slots) return next;
    const slots: Record<string, Instance[]> = {};
    for (const [name, children] of Object.entries(next.slots)) slots[name] = mapTree(children, fn);
    return { ...next, slots };
  });
}

export interface CompositeResult {
  /** The base registry with every valid composite in it. */
  registry: Registry;
  /** What is wrong with each invalid composite, at most 50. */
  findings: Finding[];
  /** Node ids of the composites that are valid. */
  valid: ReadonlySet<Id>;
  /** "name@version" of each composite node whose data parsed. */
  refOf: ReadonlyMap<Id, string>;
  /** For each composite node whose data parsed, every component ref its tree uses. */
  uses: ReadonlyMap<Id, ReadonlySet<string>>;
}

interface Candidate {
  nodeId: Id;
  ref: string;
  data: CompositeData;
  tree: Instance[];
  deps: string[];
}

/** Checks every composite in a version together, and adds the valid ones to the registry. */
export function buildComposites(base: Registry, nodes: readonly { id: Id; type: NodeType; data: unknown }[]): CompositeResult {
  const findings: Finding[] = [];
  const add = (nodeId: Id, code: string, message: string, instanceId?: string) => {
    if (findings.length >= MAX_FINDINGS) return;
    findings.push({ level: "error", step: "structural", code, message, nodeId, ...(instanceId ? { instanceId } : {}) });
  };
  const refOf = new Map<Id, string>();
  const uses = new Map<Id, Set<string>>();
  const candidates: Candidate[] = [];

  for (const node of [...nodes].filter((n) => n.type === "component").sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const parsed = CompositeData.safeParse(node.data);
    if (!parsed.success) {
      for (const issue of parsed.error.issues.slice(0, 5)) {
        const at = issue.path.length ? issue.path.join(".") : "(data)";
        add(node.id, "composite.invalid", `Composite "${node.id}" ${at}: ${issue.message}`);
      }
      continue;
    }
    const data = parsed.data;
    const ref = `${data.name}@${data.version}`;
    refOf.set(node.id, ref);
    const tree = data[TREE_FIELD][COMPOSITE_ROOT] as Instance[];
    uses.set(node.id, refsIn(tree));
    let ok = true;
    for (const [name, spec] of Object.entries(data.props)) {
      const problem = specProblem(spec);
      if (problem) {
        add(node.id, "composite.prop", `Composite ${ref} prop "${name}" is not valid: ${problem}.`);
        ok = false;
      }
    }
    if (base.get(ref)) {
      add(node.id, "composite.taken", `Composite "${node.id}" is named ${ref}, which is a coded component. Use another name or version.`);
      ok = false;
    }
    if (ok) candidates.push({ nodeId: node.id, ref, data, tree, deps: [] });
  }

  // One composite per name and version.
  const byRef = new Map<string, Candidate[]>();
  for (const c of candidates) byRef.set(c.ref, [...(byRef.get(c.ref) ?? []), c]);
  for (const [ref, list] of byRef) {
    if (list.length < 2) continue;
    for (const c of list)
      add(
        c.nodeId,
        "composite.duplicate",
        `${ref} is defined by ${list.map((x) => `"${x.nodeId}"`).join(" and ")}. Keep one, or bump a version.`,
      );
    byRef.delete(ref);
  }
  const live = [...byRef.values()].map((l) => l[0] as Candidate);
  const liveRefs = new Set(live.map((c) => c.ref));
  for (const c of live) c.deps = [...(uses.get(c.nodeId) ?? [])].filter((r) => liveRefs.has(r));

  // Order by dependency; a cycle, or nesting deeper than the limit, is refused.
  const byLiveRef = new Map(live.map((c) => [c.ref, c]));
  const state = new Map<string, "visiting" | "done" | "bad">();
  const depth = new Map<string, number>();
  const order: Candidate[] = [];
  const visit = (c: Candidate, path: string[]): boolean => {
    const s = state.get(c.ref);
    if (s === "done") return true;
    if (s === "bad") return false;
    if (s === "visiting") {
      const cycle = [...path.slice(path.indexOf(c.ref)), c.ref].join(" → ");
      add(c.nodeId, "composite.cycle", `Composites use each other in a cycle: ${cycle}. Break the cycle.`);
      return false; // every composite on the cycle fails as its visit unwinds
    }
    state.set(c.ref, "visiting");
    let ok = true;
    let d = 1;
    for (const dep of c.deps) {
      if (!visit(byLiveRef.get(dep) as Candidate, [...path, c.ref])) ok = false;
      else d = Math.max(d, (depth.get(dep) ?? 1) + 1);
    }
    if (ok && d > MAX_COMPOSITE_DEPTH) {
      add(c.nodeId, "composite.depth", `${c.ref} nests ${d} composites deep; the limit is ${MAX_COMPOSITE_DEPTH}. Flatten it.`);
      ok = false;
    }
    state.set(c.ref, ok ? "done" : "bad");
    depth.set(c.ref, d);
    if (ok) order.push(c);
    return ok;
  };
  for (const c of live) visit(c, []);

  // Check each in dependency order against the registry built so far.
  const accepted = new Map<string, ComponentDef<unknown>>();
  const valid = new Set<Id>();
  for (const c of order) {
    const before = findings.length;
    const specs = c.data.props;
    const accepts = c.data.accepts ?? [];
    const extra = new Map(accepted);
    if (accepts.length) {
      extra.set(OUTLET, {
        id: "outlet",
        version: 1,
        props: z.object({ slot: z.enum(accepts as [string, ...string[]]) }),
        render: neverRendered,
      });
    }
    const scratch = layered(base, extra);

    // Bindings: a known prop, whose every value the target prop accepts.
    const check = (list: readonly Instance[]) => {
      for (const inst of list) {
        if (inst.component === OUTLET && inst.slots)
          add(
            c.nodeId,
            "composite.outlet",
            `Outlet "${inst.id}" in ${c.ref} has children. An outlet is a place for the caller's children; remove its slots.`,
            inst.id,
          );
        const def = scratch.get(inst.component) as (ComponentDef<unknown> & { props: z.ZodObject }) | undefined;
        const shape = def?.props instanceof z.ZodObject ? (def.props.shape as Record<string, z.ZodType>) : {};
        for (const [key, value] of Object.entries(inst.props)) {
          if (!isBinding(value)) continue;
          const spec = Object.hasOwn(specs, value.$prop) ? specs[value.$prop] : undefined;
          if (!spec) {
            add(
              c.nodeId,
              "composite.binding",
              `Instance "${inst.id}" in ${c.ref} binds "${key}" to "${value.$prop}", which ${c.ref} does not declare. Declare it under props, or bind to one of: ${Object.keys(specs).join(", ") || "(none)"}.`,
              inst.id,
            );
            continue;
          }
          const field = Object.hasOwn(shape, key) ? shape[key] : undefined;
          if (!field) continue; // reported by validateTree as an unknown prop
          for (const sample of samples(spec)) {
            const r = field.safeParse(sample);
            if (!r.success) {
              add(
                c.nodeId,
                "composite.binding_type",
                `Instance "${inst.id}" in ${c.ref} binds "${key}" (${inst.component}) to "${value.$prop}" (${describeSpec(spec)}), but "${key}" refuses ${show(sample)}: ${r.error.issues[0]?.message ?? "invalid"}. Narrow "${value.$prop}" to what "${key}" accepts.`,
                inst.id,
              );
              break;
            }
          }
        }
        for (const children of Object.values(inst.slots ?? {})) check(children);
      }
    };
    check(c.tree);

    // The tree itself, with every binding filled with a valid value.
    const filled: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(specs)) filled[name] = samples(spec).find((v) => v !== undefined);
    const tree = mapTree(c.tree, (inst) => ({ ...inst, props: bindProps(inst.props, filled) }));
    // An instance whose binding was refused is not reported again for the value filled in.
    const reported = new Set(findings.slice(before).map((f) => f.instanceId));
    for (const f of validateTree(scratch, { [COMPOSITE_ROOT]: tree }, c.nodeId)) {
      if (findings.length >= MAX_FINDINGS) break;
      if (f.instanceId !== undefined && reported.has(f.instanceId)) continue;
      findings.push({ ...f, message: `In composite ${c.ref}: ${f.message}` });
    }

    if (findings.length === before) {
      const def: CompositeDef = {
        id: c.data.name,
        version: c.data.version,
        props: z.object(Object.fromEntries(Object.entries(specs).map(([k, s]) => [k, propSchema(s)]))) as z.ZodType<unknown>,
        ...(accepts.length ? { slots: accepts } : {}),
        render: neverRendered,
        composite: { nodeId: c.nodeId, tree: c.tree, specs },
      };
      accepted.set(c.ref, def);
      valid.add(c.nodeId);
    }
  }
  return { registry: layered(base, accepted), findings, valid, refOf, uses };
}

/* ------------------------------------------------------------------------------------------ */
/* Drift: a whole version against this host                                                   */
/* ------------------------------------------------------------------------------------------ */

/**
 * Checks a whole version against this host's registry (BUILD_PLAN M2-6, M3-1, M3-2, M3-4; T-33):
 * its composites (as buildComposites), its collections and forms (as buildForms), its calculators
 * with their test vectors (as buildTools), every page tree
 * against the registry plus those composites and the forms it places, and each installed agent
 * against what this host provides. Run before a version is served by
 * this deployment for the first time: rollback, preview, and the deploy check. At most 50
 * findings.
 */
export function checkAgainstHost(registry: Registry, nodes: readonly ScannedNode[], provides: HostProvides = {}): Finding[] {
  const built = buildComposites(registry, nodes);
  const forms = buildForms(nodes);
  const tools = buildTools(nodes);
  const findings: Finding[] = [...built.findings, ...forms.findings, ...tools.findings];
  const agents = new Set(provides.agents ?? []);
  for (const node of [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (findings.length >= MAX_FINDINGS) break;
    if (node.type === "agent") {
      // An installed agent names the agent it runs; this deployment must provide that exact one.
      const ref = node.data.agent;
      const install = AgentInstall.safeParse(node.data);
      if (typeof ref !== "string" || !install.success) {
        const issue = install.success ? undefined : install.error.issues[0];
        findings.push({
          level: "error",
          step: "structural",
          code: "agent.invalid",
          nodeId: node.id,
          message: `Agent node "${node.id}" is an install: { "agent": "<id>@<version>", "grants": [capabilities], "autonomy": "L0" to "L3", "memory": true or false, "events": [event names] }, nothing else${issue ? ` (${issue.path.join(".") || "data"}: ${issue.message})` : ""}.`,
        });
      } else if (!agents.has(ref)) {
        const id = ref.split("@")[0] ?? "";
        const known = [...agents].filter((a) => a.startsWith(`${id}@`));
        findings.push({
          level: "error",
          step: "structural",
          code: "agent.unknown",
          nodeId: node.id,
          message: `Agent node "${node.id}" runs "${ref}", which this deployment does not provide. ${known.length ? `It provides ${known.join(", ")}; update the install.` : "Deploy code with agents/<name>/agent.ts for it, or uninstall it."}`,
        });
      }
      continue;
    }
    // Composite trees are checked by buildComposites; page trees against the full registry.
    if (!TREE_TYPES.has(node.type) || node.type === "component") continue;
    const slots = node.data[TREE_FIELD] as unknown as Record<string, Instance[]> | undefined;
    for (const f of [
      ...validateTree(built.registry, slots, node.id),
      ...missingForms(node.id, slots, forms.forms),
      ...missingTools(node.id, slots, tools.tools),
    ]) {
      if (findings.length >= MAX_FINDINGS) break;
      findings.push(f);
    }
  }
  return findings.slice(0, MAX_FINDINGS);
}

/** Every component ref used anywhere in a tree's slots. */
export function treeRefs(slots: Readonly<Record<string, readonly Instance[]>> | undefined): Set<string> {
  const out = new Set<string>();
  for (const list of Object.values(slots ?? {})) refsIn(list, out);
  return out;
}
