/**
 * The graph as files (BUILD_PLAN M2-1: enid pull, enid push; SPEC §4 "Git and the graph").
 *
 * A snapshot is a directory:
 *   enid-base.json            { "version": "<the version it was pulled from>" }
 *   <type>/<encoded id>.json  { "id", "type", "data" }, one file per node
 * Ids are encoded with encodeURIComponent, so "route:/pricing" is route/route%3A%2Fpricing.json.
 * pull writes only into an empty directory or an earlier snapshot, and replaces only the node
 * files it owns. push reads every node file back, checks it, and turns the differences from the
 * base version into one change set.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { graphFrom, NodeType, type Graph, type JsonObject } from "@enidjs/core";

export const BASE_FILE = "enid-base.json";

export interface SnapshotNode {
  id: string;
  type: NodeType;
  data: JsonObject;
}

export class SnapshotError extends Error {
  override name = "SnapshotError";
}

const exists = async (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

const fileName = (id: string) => `${encodeURIComponent(id)}.json`;

/** Writes a snapshot. Refuses a directory that holds anything but an earlier snapshot. */
export async function writeSnapshot(dir: string, version: string, nodes: readonly SnapshotNode[]): Promise<number> {
  if (await exists(dir)) {
    const entries = await readdir(dir);
    if (entries.length && !entries.includes(BASE_FILE)) {
      throw new SnapshotError(`${dir} is not empty and is not an Enid snapshot. Pull into an empty or new directory.`);
    }
    // Replace the node files of the earlier snapshot; leave anything else alone.
    for (const type of NodeType.options) {
      const sub = join(dir, type);
      if (!(await exists(sub))) continue;
      for (const f of await readdir(sub)) if (f.endsWith(".json")) await rm(join(sub, f));
    }
  }
  await mkdir(dir, { recursive: true });
  for (const n of nodes) {
    await mkdir(join(dir, n.type), { recursive: true });
    await writeFile(join(dir, n.type, fileName(n.id)), `${JSON.stringify({ id: n.id, type: n.type, data: n.data }, null, 2)}\n`);
  }
  await writeFile(join(dir, BASE_FILE), `${JSON.stringify({ version }, null, 2)}\n`);
  return nodes.length;
}

/** Reads a snapshot back: its base version and its nodes, checked as a graph. */
export async function readSnapshot(dir: string): Promise<{ base: string; nodes: SnapshotNode[]; graph: Graph }> {
  let base: unknown;
  try {
    base = JSON.parse(await readFile(join(dir, BASE_FILE), "utf8"));
  } catch {
    throw new SnapshotError(`${dir} has no readable ${BASE_FILE}. Run enid pull ${dir} first.`);
  }
  const version = (base as { version?: unknown } | null)?.version;
  if (typeof version !== "string" || !version) throw new SnapshotError(`${join(dir, BASE_FILE)} must hold {"version": "<version id>"}.`);

  const nodes: SnapshotNode[] = [];
  for (const entry of await readdir(dir)) {
    const sub = join(dir, entry);
    if (entry === BASE_FILE || !(await stat(sub)).isDirectory()) continue;
    const type = NodeType.safeParse(entry);
    if (!type.success) throw new SnapshotError(`${sub} is not a node type directory. Use one of: ${NodeType.options.join(", ")}.`);
    for (const f of (await readdir(sub)).sort()) {
      if (!f.endsWith(".json")) continue;
      const path = join(sub, f);
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(path, "utf8"));
      } catch (e) {
        throw new SnapshotError(`${path} is not valid JSON (${(e as Error).message}). Fix the file.`);
      }
      const n = parsed as Partial<SnapshotNode> | null;
      if (!n || typeof n !== "object" || Array.isArray(n) || Object.keys(n).some((k) => !["id", "type", "data"].includes(k)))
        throw new SnapshotError(`${path} must hold exactly {"id", "type", "data"}.`);
      if (typeof n.id !== "string" || fileName(n.id) !== f)
        throw new SnapshotError(
          `${path}: the id inside the file must match the file name (${f} is the node "${decodeURIComponent(f.slice(0, -5))}").`,
        );
      if (n.type !== type.data)
        throw new SnapshotError(`${path}: the type inside the file must be "${type.data}", the directory it is in.`);
      if (!n.data || typeof n.data !== "object" || Array.isArray(n.data)) throw new SnapshotError(`${path}: "data" must be an object.`);
      nodes.push({ id: n.id, type: n.type, data: n.data });
    }
  }
  const ids = new Set<string>();
  for (const n of nodes) {
    if (ids.has(n.id)) throw new SnapshotError(`Node "${n.id}" appears in more than one type directory. Keep one.`);
    ids.add(n.id);
  }
  const r = graphFrom(Object.fromEntries(nodes.map((n) => [n.id, { type: n.type, data: n.data }])));
  if (!r.ok) throw new SnapshotError(`The snapshot is not a valid graph: ${r.finding.message}`);
  return { base: version, nodes, graph: r.graph };
}
