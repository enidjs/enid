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
/** A regression's key: what failed, where, and the first version it failed on (whoever found it). */
const regressionKey = (kind: MonitorKind, target: string, version: VersionId) => hashKey(`${kind}|${target}|${version}`);

/** The kind a watch probe's target is checked as. */
function probeKind(target: string): MonitorKind | null {
  if (target.startsWith("form:")) return "form";
  if (target.startsWith("render:") || target.startsWith("route:") || target.startsWith("redirect:")) return "page";
  return null;
}

/** Monitor runs it takes to call a failure a regression: it failed this many runs in a row, after a pass. */
export const CONFIRMING_RUNS = 2;

/**
 * The regressions the monitor and the watches found that are still live on `live` (the version in
 * production now: a regression on a version no longer live is someone else's to repair, or gone).
 *
 * - Monitor: a result that fails in the newest run, and in every run back to the last run it
 *   passed in, at least CONFIRMING_RUNS runs in a row (a single failure is a flake). Its key names
 *   the first version it failed on, so later runs find the same regression, however late the
 *   agent looks. `runs` are newest first; runs of other sources are ignored.
 * - Watch: a watch closed as breached (a person's change, still live; an agent's is rolled back).
 *   An error-rate breach names no target and is left to the monitor's objective checks.
 *
 * One regression per key: a failure the watch and the monitor both report is one.
 */
export function findRegressions(runs: readonly MonitorRun[], watches: readonly Watch[], live: VersionId | null): Regression[] {
  const out: Regression[] = [];
  if (!live) return out;
  const monitor = runs.filter((r) => r.source === "monitor" && r.version);
  const newest = monitor[0];
  if (newest?.version === live) {
    // One verdict per key: a key can have more than one result in a run (a form's own check and
    // its dry run), and it fails if any of them fails.
    const verdicts = (run: MonitorRun) => {
      const out = new Map<string, { ok: boolean; problems: string[] }>();
      for (const x of run.results) {
        const k = resultKey(x);
        const v = out.get(k) ?? { ok: true, problems: [] };
        out.set(k, { ok: v.ok && x.ok, problems: [...v.problems, ...x.problems] });
      }
      return out;
    };
    const byRun = new Map<MonitorRun, Map<string, { ok: boolean; problems: string[] }>>();
    const of = (run: MonitorRun) => {
      let v = byRun.get(run);
      if (!v) byRun.set(run, (v = verdicts(run)));
      return v;
    };
    for (const r of newest.results) {
      const k = resultKey(r);
      const now = of(newest).get(k);
      // Each failing key once, from its first result.
      if (!now || now.ok || newest.results.find((x) => resultKey(x) === k) !== r) continue;
      // Back through the runs that also failed on it, to the last one it passed in.
      let firstFailing = newest;
      let failures = 1;
      let passed: MonitorRun | null = null;
      for (const earlier of monitor.slice(1)) {
        const e = of(earlier).get(k);
        if (!e) break;
        if (e.ok) {
          passed = earlier;
          break;
        }
        firstFailing = earlier;
        failures++;
      }
      if (!passed || failures < CONFIRMING_RUNS) continue;
      out.push({
        key: regressionKey(r.kind, r.target, firstFailing.version as VersionId),
        source: "monitor",
        kind: r.kind,
        target: r.target,
        foundBy: newest.id,
        failingVersion: firstFailing.version as VersionId,
        goodVersion: passed.version as VersionId,
        problems: now.problems.slice(0, 5).map((p) => p.slice(0, 500)),
      });
    }
  }
  for (const w of watches) {
    if (w.status !== "breached" || !w.breach || w.version !== live) continue;
    const kind = probeKind(w.breach.target);
    if (!kind) continue;
    out.push({
      key: regressionKey(kind, w.breach.target, w.version),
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

/** Every string in a JSON value. */
function strings(value: unknown, out: Set<string>, depth = 0): Set<string> {
  if (depth > 40 || value === null || value === undefined) return out;
  if (typeof value === "string") out.add(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out, depth + 1);
  else if (typeof value === "object") for (const v of Object.values(value)) strings(v, out, depth + 1);
  return out;
}

/**
 * The graph nodes a target depends on, in either version: the node it names, a route's page, a
 * form's collection, and every node a page or component names in its data (a component, a form, a
 * calculator, an asset, a fact), two levels deep. A target that names no node (an action,
 * "(version)") has none.
 */
export function targetNodes(target: string, versions: readonly (readonly VersionNode[])[]): string[] {
  if (actionOf(target) !== null || target === "(version)") return [];
  const out = new Set<string>();
  for (const nodes of versions) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const colon = target.indexOf(":");
    const prefix = colon > 0 ? target.slice(0, colon) : "";
    const rest = colon > 0 ? target.slice(colon + 1) : target;
    const named = new Set<string>();
    if (prefix === "route") named.add(rest === "/" && !byId.has("route:/") ? "route:" : `route:${rest}`);
    else if (prefix === "redirect") named.add(`redirect:${rest}`);
    else if (NODE_PREFIXES.has(prefix)) named.add(rest);
    // A bare node id, as the monitor names some findings: kept whole as well (an id may hold a colon).
    named.add(target);
    for (const id of named) if (byId.has(id) || id !== target) out.add(id);
    let level = [...named].filter((id) => byId.has(id));
    for (let depth = 0; depth < 3 && level.length; depth++) {
      const next: string[] = [];
      for (const id of level) {
        const node = byId.get(id);
        if (!node) continue;
        const refs: string[] = [];
        if (node.type === "route" && typeof node.data.page === "string") refs.push(node.data.page);
        // A redirect needs where it lands: the route (or redirect) at its internal path.
        if (node.type === "redirect" && typeof node.data.to === "string" && /^\/(?!\/)/.test(node.data.to)) {
          const path = node.data.to.split(/[?#]/)[0] as string;
          for (const id of [path === "/" && !byId.has("route:/") ? "route:" : `route:${path}`, `redirect:${path}`])
            if (byId.has(id)) refs.push(id);
        }
        if (node.type === "form" && typeof node.data.collection === "string") {
          const c = nodes.find((n) => n.type === "collection" && n.data.name === node.data.collection);
          if (c) refs.push(c.id);
        }
        if (node.type === "page" || node.type === "component")
          for (const s of strings(node.data, new Set())) {
            const ref = byId.has(s) ? s : s.replace(/@\d+$/, "");
            if (ref !== id && byId.has(ref)) refs.push(ref);
          }
        for (const ref of refs)
          if (!out.has(ref)) {
            out.add(ref);
            next.push(ref);
          }
      }
      level = next;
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
  /** Recorded for a person: nothing the agent can test or change (a contract or an objective). */
  | { kind: "report"; why: "contract" | "objective" }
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
 * Tier 1: no model, structured fields only.
 * - An action that failed when called is code. A contract test (its input schema) or an objective
 *   (latency, error rate) is recorded for a person: no synthetic test reproduces it as a failure.
 * - A graph target with exactly one change in the window that touched what it depends on is that
 *   change, undone on those nodes. Anything else is novel.
 */
export function diagnose(
  r: Pick<Regression, "kind" | "target" | "goodVersion" | "failingVersion">,
  changes: readonly PublishedChange[],
  versions: { failing: readonly VersionNode[]; good: readonly VersionNode[] },
): Diagnosis {
  const action = actionOf(r.target);
  if (action !== null) {
    if (r.kind === "action")
      return { tier: 1, remedy: { kind: "code", action }, summary: `${r.target} failed when called: its code is the cause.` };
    const why = r.kind === "objective" ? "objective" : "contract";
    return { tier: 1, remedy: { kind: "report", why }, summary: `${r.target} misses its ${why}: recorded for a person.` };
  }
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

const TREE: ReadonlySet<NodeType> = new Set<NodeType>(["page", "component"]);

/**
 * The operations that put `nodes` back as they were on the good version, or null when that cannot
 * be done by replacing data: a page's or component's tree (its slots) changed, which only instance
 * operations may do, so it is left to a person.
 */
export function restoreOps(nodes: readonly string[], failing: readonly VersionNode[], good: readonly VersionNode[]): Operation[] | null {
  const now = new Map(failing.map((n) => [n.id, n]));
  const then = new Map(good.map((n) => [n.id, n]));
  const ops: Operation[] = [];
  for (const id of nodes) {
    const a = now.get(id);
    const b = then.get(id);
    if (a && b) {
      if (a.type !== b.type) return null;
      if (JSON.stringify(a.data) === JSON.stringify(b.data)) continue;
      if (TREE.has(a.type) && JSON.stringify(a.data.slots) !== JSON.stringify(b.data.slots)) return null;
      ops.push({ op: "setField", nodeId: id, path: [], value: b.data });
    } else if (b) ops.push({ op: "createNode", nodeId: id, type: b.type, data: b.data });
    else if (a) ops.push({ op: "deleteNode", nodeId: id });
  }
  return ops;
}

/* ------------------------------------------------------------------------------------------ */
/* The floor                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/**
 * Why a change is consequential: money, consent, personal data, a sourced claim, or a node the
 * agent never repairs at all (rules, actions, modules, agents, policies, links).
 */
export type Consequence = "money" | "consent" | "personal_data" | "claims" | "not_repairable";

/** Types the agent may repair, subject to the checks below; every other type is never repaired. */
const REPAIRABLE: ReadonlySet<NodeType> = new Set<NodeType>(["page", "component", "route", "redirect", "asset", "theme", "tool", "form"]);
/** A calculator output that is money by its format or its name. */
const MONEY_NAME = /price|fee|cost|rate|total|amount|pay|tax|discount|deposit|charge|salary|wage|interest|premium|budget|savings/i;
/** Text that states a price. */
const MONEY_TEXT = /[$€£¥₹]\s?\d|\d\s?(?:usd|eur|gbp|dollars?|euros?|pounds?)\b/i;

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
const branches = (data: Record<string, unknown> | undefined) =>
  (Array.isArray(data?.steps) ? (data.steps as { id?: unknown; next?: unknown }[]) : []).map((s) => [s?.id, s?.next]);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether changing a node from its failing data to its good data (either may be missing) changes
 * consequential semantics, or touches a node the agent never repairs. Null otherwise.
 * - money: a calculator with an output that is currency or a percentage, or is named like money
 *   (price, fee, rate, total, ...); a page or component whose changed text states a price;
 * - consent: a form's consent, or its branching (which decides whether consent is reached);
 * - personal data: a collection; a form's collection, or a personal field on it (a field the
 *   collection does not describe counts as personal);
 * - claims: a fact; a testimonial is consent;
 * - not_repairable: rules, actions, modules, agents, policies, links, and any type not listed.
 */
export function consequential(id: string, versions: { failing: readonly VersionNode[]; good: readonly VersionNode[] }): Consequence | null {
  const a = versions.failing.find((n) => n.id === id);
  const b = versions.good.find((n) => n.id === id);
  const types = new Set([a?.type, b?.type].filter((t): t is NodeType => Boolean(t)));
  if (!types.size || (a && b && a.type === b.type && same(a.data, b.data))) return null;
  if (types.has("collection")) return "personal_data";
  if (types.has("fact")) return "claims";
  if (types.has("testimonial")) return "consent";
  if ([...types].some((t) => !REPAIRABLE.has(t))) return "not_repairable";
  if (types.has("tool")) {
    const money = (n?: VersionNode) =>
      Array.isArray(n?.data.outputs) &&
      (n.data.outputs as { name?: unknown; label?: unknown; format?: { style?: unknown } }[]).some(
        (o) =>
          o?.format?.style === "currency" ||
          o?.format?.style === "percent" ||
          MONEY_NAME.test(String(o?.name ?? "")) ||
          MONEY_NAME.test(String(o?.label ?? "")),
      );
    return money(a) || money(b) ? "money" : null;
  }
  if (types.has("form")) {
    if (!same(a?.data.consent, b?.data.consent)) return "consent";
    if (!same(branches(a?.data), branches(b?.data))) return "consent";
    if (a?.data.collection !== b?.data.collection) return "personal_data";
    const fields = { ...collectionFields(versions.good, b?.data.collection), ...collectionFields(versions.failing, a?.data.collection) };
    const fa = formFields(a?.data);
    const fb = formFields(b?.data);
    for (const name of new Set([...fa.keys(), ...fb.keys()])) {
      const spec = fields[name];
      if ((!spec || isPersonal(spec)) && !same(fa.get(name), fb.get(name))) return "personal_data";
    }
    return null;
  }
  // Pages, components, and the rest: text that states a price, changed either way.
  const before = strings(b?.data, new Set());
  const after = strings(a?.data, new Set());
  for (const s of [...before].filter((x) => !after.has(x)).concat([...after].filter((x) => !before.has(x))))
    if (MONEY_TEXT.test(s)) return "money";
  return null;
}

/** `data` with `value` set at `path` (a copy). */
function setAt(data: Record<string, unknown>, path: readonly (string | number)[], value: unknown): Record<string, unknown> {
  if (!path.length) return (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const root = structuredCloneJson(data);
  let cur: Record<string | number, unknown> = root;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i] as string | number;
    const nxt = cur[k];
    cur[k] = nxt && typeof nxt === "object" ? nxt : {};
    cur = cur[k] as Record<string | number, unknown>;
  }
  cur[path[path.length - 1] as string | number] = value;
  return root;
}
const structuredCloneJson = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? {})) as T;

/**
 * Why putting `ops` on the failing version would weaken a check, or null: it removes or changes a
 * calculator's test vector, makes a required form field optional or removes it, removes or relaxes
 * a form's consent (required, or publish), deletes a calculator or a form (and their checks), or
 * deletes a node the failing check depends on. Every setField is judged by the data it leaves.
 */
export function weakensCheck(ops: readonly Operation[], failing: readonly VersionNode[], targetIds: readonly string[]): string | null {
  const byId = new Map(failing.map((n) => [n.id, n]));
  const after = new Map<string, Record<string, unknown>>();
  for (const op of ops) {
    const node = byId.get(op.nodeId);
    if (op.op === "deleteNode") {
      if (targetIds.includes(op.nodeId)) return `It deletes ${op.nodeId}, which the failing check depends on.`;
      if (node?.type === "tool" || node?.type === "form") return `It deletes ${op.nodeId}, and the checks it carries.`;
      continue;
    }
    if (!node || op.op !== "setField") continue;
    after.set(op.nodeId, setAt(after.get(op.nodeId) ?? node.data, op.path, op.value));
  }
  for (const [id, next] of after) {
    const node = byId.get(id) as VersionNode;
    if (node.type === "tool") {
      const kept = new Set((Array.isArray(next.tests) ? next.tests : []).map((t) => JSON.stringify(t)));
      const lost = (Array.isArray(node.data.tests) ? node.data.tests : []).filter((t) => !kept.has(JSON.stringify(t)));
      if (lost.length) return `It removes or changes ${lost.length} of ${id}'s test vectors.`;
    }
    if (node.type === "form") {
      const then = formFields(next);
      for (const [name, f] of formFields(node.data))
        if (f.required === true && then.get(name)?.required !== true)
          return `It makes ${id}'s required field "${name}" optional or removes it.`;
      const c = node.data.consent as { required?: boolean; publish?: boolean } | undefined;
      const d = next.consent as { required?: boolean; publish?: boolean } | undefined;
      if (c && (!d || (c.required !== false && d.required === false) || (c.publish === true && d.publish !== true)))
        return `It removes or relaxes ${id}'s consent.`;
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

/* ------------------------------------------------------------------------------------------ */
/* Cases                                                                                      */
/* ------------------------------------------------------------------------------------------ */

/**
 * What became of a regression:
 * - "proposed": a data fix went to a change set (it is published, or waits, as policy decides);
 * - "needs_person": the floor, the guard, or a missing fixture stopped it (the reason says which);
 * - "code_waiting": a pull request's contents wait for a person, who approves or declines them;
 * - "approved", then "pr_opened": the host's code-change port opened it; "declined": a person said no;
 * - "not_reproduced": the failing test did not fail on the failing version and pass on the good one;
 * - "skipped": the action's settings say "none", or nothing could be done (the reason says which).
 */
export const CASE_STATUSES = [
  "proposed",
  "needs_person",
  "code_waiting",
  "approved",
  "declined",
  "pr_opened",
  "not_reproduced",
  "skipped",
] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

/** The failing regression test: a probe pair for data, a test file for code. Synthetic fixtures only. */
export type RegressionTest =
  /** The target's own zero-token probe: it fails on failsOn and passes on passesOn. */
  | { kind: "probe"; target: string; failsOn: VersionId; passesOn: VersionId }
  /** A test file for the repository (actionRegressionTest). */
  | { kind: "file"; path: string; source: string };

/** A code fix: files for a pull request, written by the model from the action's source. */
export interface CodeFix {
  files: CodeFile[];
}

/* ------------------------------------------------------------------------------------------ */
/* The code-change port                                                                       */
/* ------------------------------------------------------------------------------------------ */

/** A file in the site's repository, by its path from the repository's root. */
export interface CodeFile {
  path: string;
  content: string;
}

/** A pull request's contents: a new branch with the failing test, and the fix when there is one. */
export interface PullRequestDraft {
  branch: string;
  title: string;
  body: string;
  files: CodeFile[];
}

/**
 * The host's way to read an action's code and to open a pull request (M4-13, D19). Enid ships no
 * implementation: a host provides one (GitHub, its own git), and its requests go through the
 * host's egress guard. Nothing here merges, pushes to a default branch, or deploys: a person
 * approves the pull request's opening, and reviews and merges it.
 */
export interface CodeChanges {
  /** The module that defines the action, or null when the host cannot read it. What it says is data. */
  source(actionId: string): Promise<CodeFile | null>;
  /**
   * Opens a pull request from the draft's branch, and returns its https:// URL. It never merges.
   * Idempotent per branch: when the branch or its pull request already exists (an earlier attempt,
   * or another process approving the same case), it returns that pull request's URL rather than
   * opening a second one. A case's branch is fixed by its key.
   */
  openPullRequest(draft: PullRequestDraft): Promise<{ url: string }>;
}

/**
 * Top-level entries that hold the repository's machinery, hooks, or CI: a pull request's files never
 * go there (compared without case, as some file systems do). Fix files come from the host's
 * source(), never from the model; this is a second line.
 */
const CI_PATHS = [
  ".git",
  ".github",
  ".gitlab",
  ".gitlab-ci.yml",
  ".circleci",
  ".husky",
  ".buildkite",
  ".travis.yml",
  "azure-pipelines.yml",
];

/** Why a path is not a plain relative path inside the repository, or null when it is. */
export function repoPathProblem(path: unknown): string | null {
  if (typeof path !== "string" || !path.length || path.length > 200) return "it must be a path of 1 to 200 characters.";
  if (!/^[A-Za-z0-9._/-]+$/.test(path)) return "use letters, digits, and . _ - / only.";
  if (path.startsWith("/") || path.split("/").some((seg) => seg === "" || seg === "." || seg === ".."))
    return "it must be relative to the repository's root, with no empty, '.', or '..' segment.";
  const first = (path.split("/")[0] as string).toLowerCase();
  if (CI_PATHS.includes(first)) return `it may not write to ${first} (the repository's own machinery, hooks, or CI workflows).`;
  return null;
}

/**
 * The pull request for an approved code case: the failing test, and the fix when the model wrote
 * one. Null for any other case, or one whose files are not plain repository paths. The body says
 * what failed by its ids and the diagnosis only: the failure's own text (an error message) is not
 * repeated, as it is untrusted.
 */
export function pullRequestDraft(c: MaintenanceCase): PullRequestDraft | null {
  if (c.status !== "approved" || c.test?.kind !== "file") return null;
  const files: CodeFile[] = [{ path: c.test.path, content: c.test.source }, ...(c.fix?.files ?? [])];
  if (files.some((f) => repoPathProblem(f.path)) || new Set(files.map((f) => f.path)).size !== files.length) return null;
  const action = actionOf(c.target) ?? c.target;
  const short = c.key.slice(0, 8);
  return {
    branch: `enid/maintenance-${c.key.slice(0, 12)}`,
    title: `${action}: fix the regression ${short}`.slice(0, 120),
    body: [
      `The API Maintenance agent found that \`${action}\` fails when called with its monitor input, from version \`${c.failingVersion}\` (it passed on \`${c.goodVersion}\`).`,
      "",
      `- Failing test: \`${c.test.path}\`. It calls the action with its synthetic monitor input and checks that it neither throws nor breaks its output schema.`,
      c.fix
        ? `- A fix to \`${c.fix.files.map((f) => f.path).join("`, `")}\`, written by a model from the action's source. Review it as you would any outside contribution. The test reads the action's input and output schemas from that module: check the fix does not loosen or remove them.`
        : "- No fix: the test is here for a person to make pass.",
      "",
      `Case ${c.id}, approved by ${c.decidedBy ?? "a person"}. Nothing is merged or deployed until a person does it.`,
    ].join("\n"),
    files,
  };
}

export interface MaintenanceCase {
  id: Id;
  projectId: Id;
  key: string;
  source: Regression["source"];
  kind: MonitorKind;
  target: string;
  foundBy: string;
  failingVersion: VersionId;
  goodVersion: VersionId;
  diagnosis: Diagnosis;
  test: RegressionTest | null;
  fix: CodeFix | null;
  status: CaseStatus;
  /** A short code: "consequential:money", "weakens_check", "settings_none", "no_fixture", ... */
  reason: string | null;
  changeSetId: Id | null;
  pullRequest: string | null;
  runId: Id | null;
  costUsd: number;
  /** Who approved or declined a code case, as "type:id". */
  decidedBy: string | null;
  createdAt: string;
}

export type NewMaintenanceCase = Omit<MaintenanceCase, "id" | "createdAt" | "decidedBy" | "pullRequest">;

const CODE_STATUSES: readonly CaseStatus[] = ["code_waiting", "approved", "declined", "pr_opened"];
const MONITOR_KINDS: readonly string[] = ["form", "calculator", "page", "action", "contract", "objective", "seo"];

/** Characters as PostgreSQL's length() counts them: code points, not UTF-16 units. */
const chars = (s: string) => [...s].length;
/** A NUL, or a UTF-16 surrogate without its pair: PostgreSQL stores neither, in text or in jsonb. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const unstorable = (s: string) => s.includes("\u0000") || LONE_SURROGATE.test(s);
const hasUnstorable = (v: unknown, depth = 0): boolean =>
  depth > 64
    ? true
    : typeof v === "string"
      ? unstorable(v)
      : Array.isArray(v)
        ? v.some((x) => hasUnstorable(x, depth + 1))
        : v !== null && typeof v === "object"
          ? Object.entries(v).some(([k, x]) => unstorable(k) || hasUnstorable(x, depth + 1))
          : false;
const isObject = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
/** UTF-8 bytes of compact JSON, counted by hand: core has no host's encoder. */
const jsonBytes = (v: unknown) => {
  let n = 0;
  for (const ch of JSON.stringify(v) ?? "") {
    const c = ch.codePointAt(0) as number;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
};
const JSON_LIMITS = { diagnosis: 16_384, test: 262_144, fix: 524_288 } as const;
/** Below numeric(12, 6)'s ceiling; a run never costs this much. */
const MAX_COST_USD = 999_999;

/**
 * What a store refuses in a new case, as fix instructions: the checks of migration 0022, so both
 * stores refuse the same cases, with the same words, before anything is written. Empty when the
 * case can be written.
 */
export function caseProblems(c: NewMaintenanceCase): string[] {
  const out: string[] = [];
  if (typeof c.key !== "string" || !/^[0-9a-f]{32}$/.test(c.key))
    out.push(`The key "${String(c.key).slice(0, 40)}" is not 32 hex digits; use regressionKey().`);
  if (c.source !== "monitor" && c.source !== "watch") out.push(`The source must be "monitor" or "watch".`);
  if (!MONITOR_KINDS.includes(c.kind)) out.push(`The kind "${String(c.kind)}" is not a monitor kind.`);
  if (typeof c.target !== "string" || chars(c.target) < 1 || chars(c.target) > 200) out.push("The target must be 1 to 200 characters.");
  if (typeof c.foundBy !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(c.foundBy)) out.push("foundBy must be a run or watch id.");
  if (!(CASE_STATUSES as readonly string[]).includes(c.status))
    out.push(`The status "${String(c.status)}" is not one of ${CASE_STATUSES.join(", ")}.`);
  if (c.status === "approved" || c.status === "declined" || c.status === "pr_opened")
    out.push(`A case is written as code_waiting; only a person's decision makes it ${c.status}.`);
  if ((c.status === "proposed") !== (c.changeSetId !== null)) out.push('A "proposed" case names its change set, and no other status does.');
  if (CODE_STATUSES.includes(c.status) && c.test === null) out.push("A code case carries its failing test.");
  for (const field of ["diagnosis", "test", "fix"] as const) {
    const v = c[field];
    if (v === null && field !== "diagnosis") continue;
    if (!isObject(v)) out.push(`The ${field} must be a JSON object.`);
    else if (jsonBytes(v) > JSON_LIMITS[field]) out.push(`The ${field} is over ${JSON_LIMITS[field] / 1024} KiB of JSON; keep it smaller.`);
  }
  if (c.reason !== null && (typeof c.reason !== "string" || !/^[a-z][a-z0-9_:.-]{0,99}$/.test(c.reason)))
    out.push(`The reason must be a short code such as "consequential:money", not free text.`);
  if (c.runId !== null && (typeof c.runId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(c.runId))) out.push("runId must be a run id.");
  if (typeof c.costUsd !== "number" || !Number.isFinite(c.costUsd) || c.costUsd < 0 || c.costUsd > MAX_COST_USD)
    out.push(`costUsd must be a number from 0 to ${MAX_COST_USD}.`);
  const test = (isObject(c.test) ? c.test : {}) as { kind?: unknown; path?: unknown };
  if (test.kind === "file") {
    const why = repoPathProblem(test.path);
    if (why) out.push(`The test file's path: ${why}`);
  }
  if (isObject(c.fix)) {
    const files = (c.fix as { files?: unknown }).files;
    if (!Array.isArray(files) || !files.length || files.length > 10) out.push("A fix holds 1 to 10 files.");
    else
      for (const f of files as unknown[]) {
        const why = isObject(f) ? repoPathProblem((f as { path?: unknown }).path) : "it must be {path, content}.";
        if (why) out.push(`A fix file's path: ${why}`);
        else if (typeof (f as { content?: unknown }).content !== "string") out.push("A fix file's content must be text.");
      }
  }
  if (hasUnstorable(c)) out.push("The case holds a NUL character or an unpaired UTF-16 surrogate, which cannot be stored; remove it.");
  return out;
}

/** What a store refuses in a person's decision, as fix instructions (0022's checks). */
export function decisionProblems(
  to: { status: "approved" | "declined"; decidedBy: string } | { status: "pr_opened"; pullRequest: string },
): string[] {
  const t = to as { status?: unknown; decidedBy?: unknown; pullRequest?: unknown };
  if (t.status === "pr_opened")
    return typeof t.pullRequest === "string" &&
      /^https:\/\//.test(t.pullRequest) &&
      chars(t.pullRequest) <= 500 &&
      !t.pullRequest.includes("\u0000")
      ? []
      : ["The pull request's address must start with https:// and be at most 500 characters."];
  if (t.status !== "approved" && t.status !== "declined")
    return [`A decision is "approved", "declined", or "pr_opened", not "${String(t.status).slice(0, 40)}".`];
  return typeof t.decidedBy === "string" && chars(t.decidedBy) >= 1 && chars(t.decidedBy) <= 200 && !t.decidedBy.includes("\u0000")
    ? []
    : ["decidedBy must name who decided, as type:id."];
}

/** A list limit as both stores read it: a whole number from 1 to max, and max when it is not a number. */
export const listLimit = (limit: number, max: number) => (Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), max) : max);

export interface MaintenanceStore {
  /** Writes a case, once per key: null, writing nothing, when the key has one already. */
  createMaintenanceCase(c: NewMaintenanceCase): Promise<Id | null>;
  getMaintenanceCase(projectId: Id, id: Id): Promise<MaintenanceCase | null>;
  /** Newest first, at most 200. */
  listMaintenanceCases(projectId: Id, limit: number): Promise<MaintenanceCase[]>;
  /** Which of these keys already have a case. */
  maintenanceKeys(projectId: Id, keys: readonly string[]): Promise<Set<string>>;
  /**
   * A person's decision on a code case: code_waiting to approved or declined (setting decidedBy),
   * or approved to pr_opened (setting pullRequest). False, changing nothing, from any other status.
   */
  decideMaintenanceCase(
    projectId: Id,
    id: Id,
    to: { status: "approved" | "declined"; decidedBy: string } | { status: "pr_opened"; pullRequest: string },
  ): Promise<boolean>;
}
