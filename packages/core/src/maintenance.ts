/**
 * Self-maintenance (BUILD_PLAN M4-13; SPEC §19.2, §19.3, D19). Pure code: what the API Maintenance
 * agent decides without a model.
 *
 * - Maintenance settings on an action say what the agent may do when it regresses: nothing,
 *   propose only (every proposal waits for a person), or data repair under policy.
 * - A regression is found by deterministic monitoring, never by a model: a result that fails in the
 *   newest API Monitor run and passed in the run before it, or a watch closed as breached (a
 *   person's change that broke a probe and is still live). Each has a key, handled once.
 * - Tier 1 diagnosis reads structured fields only (kinds, targets, versions, the change history's
 *   touched keys), never the problems' text, so a run that only diagnoses at tier 1 is not tainted.
 *   A graph target with exactly one suspect change is restored to the last version it passed on;
 *   an action is code; anything else is novel, and only then may a model choose among candidates.
 * - The floor: consequential semantics (money, consent, personal data, sourced claims) are never
 *   repaired by the agent, whatever the settings say. A fix never weakens a check.
 */
import { z } from "zod";
import type { MonitorKind, MonitorResult, MonitorRun } from "./action-contracts";
import type { Id, NodeType, Operation, VersionId } from "./contracts";
import { isPersonal, type FieldSpec } from "./forms";
import type { Watch } from "./watch";

/* ------------------------------------------------------------------------------------------ */
/* Settings                                                                                   */
/* ------------------------------------------------------------------------------------------ */

/**
 * What the API Maintenance agent may do when an action regresses:
 * - "none": nothing;
 * - "propose" (the default): every proposal waits for a person, and code goes to a pull request;
 * - "data": data fixes are published under policy (decide() and the agent's autonomy).
 */
export const MAINTENANCE_MODES = ["none", "propose", "data"] as const;
export type MaintenanceMode = (typeof MAINTENANCE_MODES)[number];
export const ActionMaintenance = z.object({ agent: z.enum(MAINTENANCE_MODES) }).strict();
export type ActionMaintenance = z.infer<typeof ActionMaintenance>;
export const DEFAULT_MAINTENANCE: ActionMaintenance = { agent: "propose" };

/** Problems with an action's maintenance settings, each saying what to write instead. */
export function maintenanceProblems(id: string, maintenance: unknown): string[] {
  if (maintenance === undefined) return [];
  return ActionMaintenance.safeParse(maintenance).success
    ? []
    : [`Action "${id}": maintenance is { agent: "none" | "propose" | "data" }, e.g. maintenance: { agent: "propose" }.`];
}

/* ------------------------------------------------------------------------------------------ */
/* Regressions                                                                                */
/* ------------------------------------------------------------------------------------------ */

export interface Regression {
  /** 32 hex characters: the evidence key, handled once. */
  key: string;
  source: "monitor" | "watch";
  kind: MonitorKind;
  /** As the monitor or the watch names it: "form:quote", "render:home", "route:/about", "action:leads.refer". */
  target: string;
  /** The monitor run or the watch that found it. */
  foundBy: string;
  /** The version it fails on. */
  failingVersion: VersionId;
  /** The last version it passed on. */
  goodVersion: VersionId;
  /** What failed, as recorded: untrusted text (an action's error message can hold anything). Never read at tier 1. */
  problems: string[];
}

/** 32 hex characters from a string: four FNV-1a hashes with different seeds. Not for secrets. */
export function hashKey(s: string): string {
  let out = "";
  for (const seed of [0x811c9dc5, 0x01000193, 0x2f6b4f1d, 0x5bd1e995]) {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}

const resultKey = (r: Pick<MonitorResult, "kind" | "target">) => `${r.kind}|${r.target}`;

/** The kind a watch probe's target is checked as. */
function probeKind(target: string): MonitorKind | null {
  if (target.startsWith("form:")) return "form";
  if (target.startsWith("render:") || target.startsWith("route:") || target.startsWith("redirect:")) return "page";
  return null;
}

/**
 * The regressions in the newest monitor run (against the run before it) and in breached watches.
 * `runs` are the monitor's runs (source "monitor"), newest first; only the first two are compared.
 * A watch rolled back is repaired already; one breached is a person's change still live.
 */
export function findRegressions(runs: readonly MonitorRun[], watches: readonly Watch[] = []): Regression[] {
  const out: Regression[] = [];
  const [now, before] = runs.filter((r) => r.source === "monitor");
  if (now?.version && before?.version) {
    const passed = new Map(before.results.map((r) => [resultKey(r), r.ok]));
    for (const r of now.results) {
      if (r.ok || passed.get(resultKey(r)) !== true) continue;
      out.push({
        key: hashKey(`monitor|${r.kind}|${r.target}|${now.version}`),
        source: "monitor",
        kind: r.kind,
        target: r.target,
        foundBy: now.id,
        failingVersion: now.version,
        goodVersion: before.version,
        problems: r.problems.slice(0, 5).map((p) => p.slice(0, 500)),
      });
    }
  }
  for (const w of watches) {
    if (w.status !== "breached" || !w.breach || w.breach.kind === "errors") continue;
    const kind = probeKind(w.breach.target);
    if (!kind) continue;
    out.push({
      key: hashKey(`watch|${kind}|${w.breach.target}|${w.version}`),
      source: "watch",
      kind,
      target: w.breach.target,
      foundBy: w.id,
      failingVersion: w.version,
      goodVersion: w.previousVersion,
      problems: [w.breach.detail.slice(0, 500)],
    });
  }
  return [...new Map(out.map((r) => [r.key, r])).values()];
}

/* ------------------------------------------------------------------------------------------ */
/* Tier 1 diagnosis                                                                           */
/* ------------------------------------------------------------------------------------------ */

/** A node as read from one version. */
export type VersionNode = { id: Id; type: NodeType; data: Record<string, unknown> };

/** The action a target names, or null: "action:leads.refer" is "leads.refer". */
export const actionOf = (target: string): string | null => (target.startsWith("action:") ? target.slice("action:".length) : null);

const NODE_PREFIXES = new Set(["page", "render", "form", "tool", "collection", "component", "fact", "asset", "theme"]);

/**
 * The graph nodes a target depends on, in either version: the node it names, a route's page, a
 * form's collection. A target that names no node (an action, "(version)") has none.
 */
export function targetNodes(target: string, versions: readonly (readonly VersionNode[])[]): string[] {
  if (actionOf(target) !== null || target === "(version)") return [];
  const out = new Set<string>();
  for (const nodes of versions) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const colon = target.indexOf(":");
    const prefix = colon > 0 ? target.slice(0, colon) : "";
    const rest = colon > 0 ? target.slice(colon + 1) : target;
    let id: string;
    if (prefix === "route") id = rest === "/" && !byId.has("route:/") ? "route:" : `route:${rest}`;
    else if (prefix === "redirect") id = `redirect:${rest}`;
    else if (NODE_PREFIXES.has(prefix)) id = rest;
    else id = target;
    out.add(id);
    const node = byId.get(id);
    if (node?.type === "route" && typeof node.data.page === "string") out.add(node.data.page);
    if (node?.type === "form" && typeof node.data.collection === "string") {
      const c = nodes.find((n) => n.type === "collection" && n.data.name === node.data.collection);
      if (c) out.add(c.id);
    }
  }
  return [...out].sort();
}

/** A change published between the good version and the failing one, as the history records it. */
export interface PublishedChange {
  changeSetId: Id;
  /** Its classification's touched keys ("home#field:title", "pricing"). */
  touched: readonly string[];
}

export type Remedy =
  /** Put these nodes back as they were on the good version: the suspect change's doing, undone. */
  | { kind: "restore"; changeSetId: Id; nodes: string[] }
  /** The action's code: a pull request with a failing test and the fix. */
  | { kind: "code"; action: string }
  /** Tier 1 found no single cause: the candidates a model may choose among. */
  | { kind: "novel"; suspects: Id[] };

export interface Diagnosis {
  tier: 1 | 3;
  remedy: Remedy;
  /** What was concluded, in one sentence of ids and versions (no problem text). */
  summary: string;
}

const nodeOfKey = (k: string) => k.split("#")[0] as string;

/**
 * Tier 1: no model, structured fields only. An action target is code. A graph target with exactly
 * one change in the window that touched what it depends on is that change, undone on those nodes.
 * Anything else is novel.
 */
export function diagnose(
  r: Pick<Regression, "kind" | "target" | "goodVersion" | "failingVersion">,
  changes: readonly PublishedChange[],
  versions: { failing: readonly VersionNode[]; good: readonly VersionNode[] },
): Diagnosis {
  const action = actionOf(r.target);
  if (action !== null)
    return { tier: 1, remedy: { kind: "code", action }, summary: `${r.target} fails as an action: its code is the cause.` };
  const nodes = new Set(targetNodes(r.target, [versions.failing, versions.good]));
  const suspects = changes.filter((c) => c.touched.some((k) => nodes.has(nodeOfKey(k))));
  if (nodes.size && suspects.length === 1) {
    const s = suspects[0] as PublishedChange;
    const hit = [...new Set(s.touched.map(nodeOfKey).filter((id) => nodes.has(id)))].sort();
    return {
      tier: 1,
      remedy: { kind: "restore", changeSetId: s.changeSetId, nodes: hit },
      summary: `${r.target} passed on ${r.goodVersion} and fails on ${r.failingVersion}; change set ${s.changeSetId} is the only change to ${hit.join(", ")} between them.`,
    };
  }
  return {
    tier: 1,
    remedy: { kind: "novel", suspects: suspects.map((s) => s.changeSetId) },
    summary: `${r.target}: ${suspects.length} changes between ${r.goodVersion} and ${r.failingVersion} touched what it depends on.`,
  };
}

/** The operations that put `nodes` back as they were on the good version. */
export function restoreOps(nodes: readonly string[], failing: readonly VersionNode[], good: readonly VersionNode[]): Operation[] {
  const now = new Map(failing.map((n) => [n.id, n]));
  const then = new Map(good.map((n) => [n.id, n]));
  const ops: Operation[] = [];
  for (const id of nodes) {
    const a = now.get(id);
    const b = then.get(id);
    if (a && b) {
      if (JSON.stringify(a.data) !== JSON.stringify(b.data)) ops.push({ op: "setField", nodeId: id, path: [], value: b.data });
    } else if (b) ops.push({ op: "createNode", nodeId: id, type: b.type, data: b.data });
    else if (a) ops.push({ op: "deleteNode", nodeId: id });
  }
  return ops;
}

/* ------------------------------------------------------------------------------------------ */
/* The floor                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export type Consequence = "money" | "consent" | "personal_data" | "claims";

const collectionFields = (nodes: readonly VersionNode[], name: unknown): Record<string, FieldSpec> => {
  const c = nodes.find((n) => n.type === "collection" && n.data.name === name);
  const f = c?.data.fields;
  return f && typeof f === "object" && !Array.isArray(f) ? (f as Record<string, FieldSpec>) : {};
};
const formFields = (data: Record<string, unknown> | undefined): Map<string, { required?: boolean }> => {
  const out = new Map<string, { required?: boolean }>();
  const steps = Array.isArray(data?.steps) ? (data.steps as { fields?: unknown }[]) : [];
  for (const s of steps)
    for (const f of Array.isArray(s?.fields) ? (s.fields as { field?: unknown; required?: boolean }[]) : [])
      if (f && typeof f.field === "string") out.set(f.field, f);
  return out;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether changing a node from its failing data to its good data (either may be missing) changes
 * consequential semantics: a calculator with a currency output (money); a collection (personal
 * data); a form's consent, its collection, or a personal field on it; a fact (a sourced claim,
 * which may be a price) or a testimonial (a person's consent to be quoted). Null otherwise.
 */
export function consequential(id: string, versions: { failing: readonly VersionNode[]; good: readonly VersionNode[] }): Consequence | null {
  const a = versions.failing.find((n) => n.id === id);
  const b = versions.good.find((n) => n.id === id);
  const types = new Set([a?.type, b?.type].filter(Boolean));
  if (!types.size || (a && b && a.type === b.type && same(a.data, b.data))) return null;
  if (types.has("collection")) return "personal_data";
  if (types.has("fact")) return "claims";
  if (types.has("testimonial")) return "consent";
  if (types.has("tool")) {
    const money = (n?: VersionNode) =>
      Array.isArray(n?.data.outputs) && (n.data.outputs as { format?: { style?: unknown } }[]).some((o) => o?.format?.style === "currency");
    return money(a) || money(b) ? "money" : null;
  }
  if (types.has("form")) {
    if (!same(a?.data.consent, b?.data.consent)) return "consent";
    if (a?.data.collection !== b?.data.collection) return "personal_data";
    const fields = { ...collectionFields(versions.good, b?.data.collection), ...collectionFields(versions.failing, a?.data.collection) };
    const fa = formFields(a?.data);
    const fb = formFields(b?.data);
    for (const name of new Set([...fa.keys(), ...fb.keys()])) {
      const spec = fields[name];
      // A field the collection does not describe counts as personal: the safe default.
      if ((!spec || isPersonal(spec)) && !same(fa.get(name), fb.get(name))) return "personal_data";
    }
  }
  return null;
}

/**
 * Why putting `ops` on the failing version would weaken a check, or null: it removes or changes a
 * calculator's test vector, makes a required form field optional or removes it, removes or relaxes
 * a form's consent, or deletes a node the failing check depends on.
 */
export function weakensCheck(ops: readonly Operation[], failing: readonly VersionNode[], targetIds: readonly string[]): string | null {
  const byId = new Map(failing.map((n) => [n.id, n]));
  for (const op of ops) {
    if (op.op === "deleteNode" && targetIds.includes(op.nodeId)) return `It deletes ${op.nodeId}, which the failing check depends on.`;
    const node = byId.get(op.nodeId);
    if (!node || op.op !== "setField" || op.path.length) continue;
    const next = (op.value && typeof op.value === "object" ? op.value : {}) as Record<string, unknown>;
    if (node.type === "tool") {
      const kept = new Set((Array.isArray(next.tests) ? next.tests : []).map((t) => JSON.stringify(t)));
      const lost = (Array.isArray(node.data.tests) ? node.data.tests : []).filter((t) => !kept.has(JSON.stringify(t)));
      if (lost.length) return `It removes or changes ${lost.length} of ${op.nodeId}'s test vectors.`;
    }
    if (node.type === "form") {
      const then = formFields(next);
      for (const [name, f] of formFields(node.data))
        if (f.required === true && then.get(name)?.required !== true)
          return `It makes ${op.nodeId}'s required field "${name}" optional or removes it.`;
      const c = node.data.consent as { required?: boolean } | undefined;
      const d = next.consent as { required?: boolean } | undefined;
      if (c && (!d || (c.required !== false && d.required === false))) return `It removes or relaxes ${op.nodeId}'s consent.`;
    }
  }
  return null;
}

/* ------------------------------------------------------------------------------------------ */
/* The failing test for code                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** A regression test for an action, on a synthetic fixture: its declared monitor input. */
export interface ActionRegressionTest {
  action: string;
  /** Path of the test file in the repository. */
  path: string;
  /** The file's source. */
  source: string;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9.-]/g, "-").slice(0, 80);

/**
 * A node:test file that calls the action with its monitor input, as the API Monitor does, and
 * asserts it neither throws nor breaks its output schema. `importPath` is the action's module,
 * relative to the test file. It fails today (that is the regression) and passes once the code is
 * fixed. Null when the action declares no monitor input: there is no synthetic fixture to call it
 * with, and a real call is never replayed.
 */
export function actionRegressionTest(
  def: { id: string; monitor?: { input: unknown } },
  importPath: string,
  found: { key: string; version: VersionId },
): ActionRegressionTest | null {
  if (!def.monitor) return null;
  const lit = (v: unknown) => JSON.stringify(v);
  const source = [
    "/**",
    ` * Regression ${found.key.replace(/[^0-9a-f]/g, "")} (the API Maintenance agent, M4-13): the action failed on`,
    ` * version ${found.version.replace(/[^A-Za-z0-9._:-]/g, "")} when called with its monitor input, a synthetic fixture.`,
    " */",
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    `import * as mod from ${lit(importPath)};`,
    "",
    `const ID = ${lit(def.id)};`,
    `const INPUT = ${lit(def.monitor.input)};`,
    "",
    "type Def = {",
    "  input: { parse(v: unknown): unknown };",
    "  output?: { safeParse(v: unknown): { success: boolean } };",
    "  run(a: unknown): unknown;",
    "};",
    "// The module's action with this id, whichever export holds it.",
    'const def = Object.values(mod).find((x) => !!x && typeof x === "object" && (x as { id?: unknown }).id === ID) as Def | undefined;',
    "",
    "test(`${ID} runs with its monitor input and keeps its output schema`, async () => {",
    "  assert.ok(def, `The module exports no action with id ${ID}.`);",
    '  const actor = { type: "system", id: "system:monitor" };',
    '  const ctx = { actor, principal: actor, projectId: "regression-test", idempotencyKey: "regression-test", tainted: false };',
    "  const output = await def.run({ input: def.input.parse(INPUT), ctx });",
    "  if (def.output) assert.ok(def.output.safeParse(output).success, `${ID}'s output does not match its output schema.`);",
    "});",
    "",
  ].join("\n");
  return { action: def.id, path: `test/regressions/${safeName(def.id)}-${found.key.slice(0, 8)}.test.ts`, source };
}
