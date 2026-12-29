/**
 * The site editor's draft: one open change set per person, whose intent starts with "Site editor:".
 * A save proposes a new change set holding the draft's operations and the new ones, against the
 * draft's base, through the change-set service; the old draft is then retired with reject (see the
 * plan, docs/proposals/2026-12-03-site-editor-plan.md). Nothing here writes: it reads change sets
 * through the service (decide() for graph.read) and computes.
 */
import {
  applyOperations,
  buildComposites,
  type ActorRef,
  type ChangeSetRecord,
  type Graph,
  type GraphNode,
  type Id,
  type Instance,
  type JsonObject,
  type NodeType,
  type Operation,
  type Registry,
  TREE_FIELD,
  type VersionId,
} from "@enidjs/core";
import type { ChangeSetService, GraphService } from "@enidjs/server";

export const DRAFT_PREFIX = "Site editor:";
/** The most operations a draft holds; a change set holds 500. */
export const MAX_DRAFT_OPS = 400;

export interface Drafts {
  /** The draft this person edits: their newest editor change set they may still replace. */
  current: ChangeSetRecord | null;
  /** Their editor change sets waiting for someone else's approval. */
  waiting: { id: Id; intent: string; createdAt: string }[];
  /** Older open editor drafts (another tab, an interrupted save): retired on the next save. */
  stale: Id[];
}

const mine = (by: ActorRef, actor: { type: string; id: string }) => actor.type === by.type && actor.id === by.id;

/**
 * This person's editor change sets, read through the service. The current draft is the newest
 * approved one: approved means they may publish it, so they may also replace it.
 */
export async function findDrafts(changeSets: ChangeSetService, projectId: Id, by: ActorRef): Promise<Drafts> {
  const approved: { id: Id; createdAt: string }[] = [];
  const waiting: Drafts["waiting"] = [];
  for (const status of ["approved", "awaiting_approval"] as const) {
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const r = await changeSets.list(projectId, by, { status, limit: 100, cursor });
      for (const item of r.items) {
        if (!mine(by, item.actor) || !item.intent.startsWith(DRAFT_PREFIX)) continue;
        if (status === "approved") approved.push({ id: item.id, createdAt: item.createdAt });
        else waiting.push({ id: item.id, intent: item.intent, createdAt: item.createdAt });
      }
      if (!r.next) break;
      cursor = r.next;
    }
  }
  // listOpen is newest first; keep that order explicitly.
  approved.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
  const [newest, ...older] = approved;
  const current = newest ? await changeSets.get(projectId, newest.id, by) : null;
  return { current, waiting, stale: older.map((o) => o.id) };
}

const sameTarget = (a: Operation, b: Operation): boolean => {
  if (a.op === "setProp" && b.op === "setProp") return a.nodeId === b.nodeId && a.instanceId === b.instanceId && a.prop === b.prop;
  if (a.op === "setField" && b.op === "setField") return a.nodeId === b.nodeId && a.path.join("\u0000") === b.path.join("\u0000");
  return false;
};

/**
 * The draft's operations followed by the new ones, kept short where that is safe:
 * - a later setProp or setField on the same target replaces the earlier one (neither changes the
 *   structure other operations depend on, and the new one was made against the site as it is);
 * - deleting a node the draft created drops what the draft did to it from its creation on (an
 *   earlier delete of a published node with the same id stays).
 * Everything else is appended as it is, so the operations replay in the order they were made, each
 * against the site the one before it left: removing an instance the draft added is a plain
 * removeInstance after the add, never a rewrite of earlier operations (indexes and the instances
 * inside it depend on those).
 */
export function mergeOps(existing: readonly Operation[], added: readonly Operation[]): Operation[] {
  let ops = [...existing];
  for (const op of added) {
    if (op.op === "deleteNode") {
      let created = -1;
      ops.forEach((o, i) => {
        if (o.op === "createNode" && o.nodeId === op.nodeId) created = i;
      });
      if (created !== -1) {
        ops = ops.filter((o, i) => i < created || o.nodeId !== op.nodeId);
        continue;
      }
    }
    ops = ops.filter((o) => !sameTarget(o, op));
    ops.push(op);
  }
  return ops;
}

/** The site as the editor shows it: a version with the draft's operations applied. */
export interface WorkingSite {
  base: VersionId;
  graph: Graph;
  /** That version without the draft, to name what the draft removes or renames. */
  before: Graph;
  registry: Registry;
  /** The draft's operations no longer apply to its base (should not happen); the base is shown. */
  broken: boolean;
}

/** Reads a version through the graph service (the draft's base, or what env serves) and applies the draft. */
export async function workingSite(
  graph: GraphService,
  projectId: Id,
  by: ActorRef,
  registry: Registry,
  draft: ChangeSetRecord | null,
  env: "staging" | "production" = "production",
): Promise<WorkingSite> {
  const read = await graph.nodes(projectId, by, draft ? { version: draft.baseVersion } : { env });
  const baseGraph: Graph = new Map(read.nodes.map((n) => [n.id, { type: n.type, data: n.data } as GraphNode]));
  let g = baseGraph;
  let broken = false;
  if (draft) {
    const applied = applyOperations(baseGraph, draft.ops);
    if (applied.ok) g = applied.graph;
    else broken = true;
  }
  const nodes = [...g].map(([id, n]) => ({ id, type: n.type, data: n.data }));
  return { base: read.version, graph: g, before: baseGraph, registry: buildComposites(registry, nodes).registry, broken };
}

/* ------------------------------------------------------------------------------------------ */
/* Reading pages out of the working graph                                                     */
/* ------------------------------------------------------------------------------------------ */

export interface PageInfo {
  id: Id;
  title: string;
  description: string;
  /** Every path that serves it: route ids without the prefix. */
  paths: string[];
  slots: Record<string, Instance[]>;
}

const ROUTE = "route:";

/** Pages, with the paths their routes give them, home first, then by path. */
export function pagesOf(g: Graph): PageInfo[] {
  const paths = new Map<Id, string[]>();
  for (const [id, n] of g) {
    if (n.type !== "route" || !id.startsWith(ROUTE)) continue;
    const page = (n.data as { page?: unknown }).page;
    if (typeof page === "string") paths.set(page, [...(paths.get(page) ?? []), id.slice(ROUTE.length) || "/"]);
  }
  const out: PageInfo[] = [];
  for (const [id, n] of g) {
    if (n.type !== "page") continue;
    const d = n.data as { title?: unknown; description?: unknown; [TREE_FIELD]?: unknown };
    out.push({
      id,
      title: typeof d.title === "string" ? d.title : id,
      description: typeof d.description === "string" ? d.description : "",
      paths: (paths.get(id) ?? []).sort(),
      slots: (typeof d[TREE_FIELD] === "object" && d[TREE_FIELD] !== null ? d[TREE_FIELD] : {}) as Record<string, Instance[]>,
    });
  }
  const key = (p: PageInfo) => (p.paths.includes("/") ? "" : (p.paths[0] ?? `~${p.id}`));
  return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

export interface Located {
  inst: Instance;
  /** The parent instance, or null at a page slot. */
  parent: Instance | null;
  slot: string;
  index: number;
  /** The instances from the page slot down to this one, this one last. */
  trail: Instance[];
}

/** Finds an instance in a page's slots by id. */
export function locate(slots: Readonly<Record<string, readonly Instance[]>>, id: string): Located | null {
  const walk = (list: readonly Instance[], parent: Instance | null, slot: string, trail: Instance[]): Located | null => {
    for (let index = 0; index < list.length; index++) {
      const inst = list[index] as Instance;
      if (inst.id === id) return { inst, parent, slot, index, trail: [...trail, inst] };
      for (const [name, children] of Object.entries(inst.slots ?? {})) {
        const found = walk(children, inst, name, [...trail, inst]);
        if (found) return found;
      }
    }
    return null;
  };
  for (const [slot, list] of Object.entries(slots)) {
    const found = walk(list, null, slot, []);
    if (found) return found;
  }
  return null;
}

/** Every instance id in a tree, for picking fresh ones. */
export function idsIn(slots: Readonly<Record<string, readonly Instance[]>>): Set<string> {
  const out = new Set<string>();
  const walk = (list: readonly Instance[]) => {
    for (const inst of list) {
      out.add(inst.id);
      for (const children of Object.values(inst.slots ?? {})) walk(children);
    }
  };
  for (const list of Object.values(slots)) walk(list);
  return out;
}

/** A fresh id like "hero-4k2x9q", unused in `taken`. */
export function freshId(stem: string, taken: ReadonlySet<string>): string {
  const base =
    stem
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "item";
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const id = `${base}-${[...bytes].map((b) => (b % 36).toString(36)).join("")}`;
    if (!taken.has(id)) return id;
  }
}

/** A copy of a tree with every instance given a fresh id (a page made from a template). */
export function withFreshIds(list: readonly Instance[], taken: Set<string>): Instance[] {
  return list.map((inst) => {
    const id = freshId(inst.id.replace(/-[a-z0-9]{4}$/, ""), taken);
    taken.add(id);
    const slots = inst.slots ? Object.fromEntries(Object.entries(inst.slots).map(([k, v]) => [k, withFreshIds(v, taken)])) : undefined;
    return { id, component: inst.component, props: structuredClone(inst.props) as JsonObject, ...(slots ? { slots } : {}) };
  });
}

/** Node ids of a type, for checking a new id is free. */
export const nodeIds = (g: Graph, type?: NodeType) => new Set([...g].filter(([, n]) => !type || n.type === type).map(([id]) => id));
