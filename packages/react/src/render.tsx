/**
 * Page renderer (BUILD_PLAN M1-5; SPEC §5.6; threat T-05).
 *
 * compileTree validates a whole page or component tree first and turns it into a frozen render
 * plan, or returns every finding. Nothing is rendered from a tree with a single finding: no
 * partial pages, no silently dropped instance. Props in the plan are the schema's parsed output,
 * so defaults are applied and nothing unparsed reaches a component. Image URL props must be a
 * same-site path or on the site's image hosts (the same list the Content-Security-Policy uses).
 *
 * Composites (M3-1) are expanded here, before anything renders: the composite's tree with each
 * binding filled from the instance's parsed props, each outlet replaced by the instance's
 * children for that slot, and inner ids namespaced under the instance id. The expanded instances
 * are then compiled like any others, props re-validated and image hosts checked, so a composite
 * can never render something its parts would refuse.
 *
 * A plan depends only on the tree, so a host compiles it once per version and reuses it.
 */
import { createElement, Fragment, type ReactNode } from "react";
import {
  bindProps,
  imageHostReason,
  isComposite,
  OUTLET,
  urlKindOf,
  validateTree,
  type ComponentDef,
  type CompositeDef,
  type Finding,
  type Instance,
  type Registry,
} from "@enidjs/core";
import type { z } from "zod";
import type { EmbedProvider } from "./embed-hosts";

export interface SitePolicy {
  /** Hosts images may load from besides this site, e.g. "cdn.example.com". Also feeds img-src in the CSP. */
  imageHosts: readonly string[];
  /** Hosts a redirect node may send visitors to, besides this site (M3-6, T-32). Exact hostnames, e.g. "shop.example.com". */
  redirectHosts?: readonly string[];
  /** Video players embed@1 may use (M3-14). Also feeds frame-src in the CSP: pass the same list to enidProxy. */
  embeds?: readonly EmbedProvider[];
}

export interface PlanNode {
  readonly id: string;
  readonly def: ComponentDef<unknown>;
  readonly props: unknown;
  readonly slots: Readonly<Record<string, readonly PlanNode[]>>;
}
export type Plan = Readonly<Record<string, readonly PlanNode[]>>;
export type CompileResult = { ok: true; plan: Plan } | { ok: false; findings: Finding[] };

export class RenderError extends Error {
  override name = "RenderError";
  constructor(readonly findings: readonly Finding[]) {
    super(`The tree did not validate (${findings.length} finding(s)); nothing was rendered. First: ${findings[0]?.message ?? "unknown"}`);
  }
}

type ObjectSchema = z.ZodObject & { shape: Record<string, z.ZodType> };

/** Validates the tree and compiles it to a render plan, or returns every finding. */
export function compileTree(
  registry: Registry,
  slots: Readonly<Record<string, readonly Instance[]>> | undefined,
  policy: SitePolicy,
  nodeId?: string,
): CompileResult {
  const findings = validateTree(registry, slots, nodeId);
  if (findings.length) return { ok: false, findings };

  const urlFindings: Finding[] = [];
  const finding = (code: string, message: string, instanceId: string) => {
    const f: Finding = { level: "error", step: "structural", code, message, instanceId };
    if (nodeId !== undefined) f.nodeId = nodeId;
    urlFindings.push(f);
  };

  /** A composite instance as the instances it stands for. */
  const expand = (inst: Instance, def: CompositeDef): Instance[] => {
    const parsed = (def.props as unknown as ObjectSchema).strict().safeParse(inst.props);
    const values = (parsed.success ? parsed.data : {}) as Record<string, unknown>;
    const visit = (list: readonly Instance[]): Instance[] =>
      list.flatMap((child) => {
        if (child.component === OUTLET) return [...(inst.slots?.[String(child.props.slot)] ?? [])];
        const out: Instance = { id: `${inst.id}/${child.id}`, component: child.component, props: bindProps(child.props, values) };
        if (child.slots) out.slots = Object.fromEntries(Object.entries(child.slots).map(([s, l]) => [s, visit(l)]));
        return [out];
      });
    return visit(def.composite.tree);
  };

  const compile = (inst: Instance, depth = 0): PlanNode[] => {
    const def = registry.get(inst.component);
    if (!def) {
      finding("component.unknown", `Instance "${inst.id}" uses component "${inst.component}", which is not registered.`, inst.id);
      return [];
    }
    if (isComposite(def)) {
      if (depth > 32) {
        finding("composite.depth", `Instance "${inst.id}" (${inst.component}) nests composites too deeply to render.`, inst.id);
        return [];
      }
      return expand(inst, def).flatMap((i) => compile(i, depth + 1));
    }
    const schema = def.props as unknown as ObjectSchema;
    const parsed = schema.strict().safeParse(inst.props);
    if (!parsed.success) {
      // Only reachable through a composite: a page's own instances passed validateTree above.
      finding("prop.invalid", `Instance "${inst.id}" (${inst.component}): ${parsed.error.issues[0]?.message ?? "invalid props"}`, inst.id);
      return [];
    }
    const props = parsed.data as Record<string, unknown>;
    for (const [key, field] of Object.entries(schema.shape)) {
      const value = props[key];
      if (typeof value !== "string" || urlKindOf(field) !== "image") continue;
      const reason = imageHostReason(value, policy.imageHosts);
      if (reason) finding("url.host", `Instance "${inst.id}" (${inst.component}) prop "${key}" is refused because ${reason}`, inst.id);
    }
    if (def.id === "embed" && def.version === 1 && !(policy.embeds ?? []).includes(props.provider as EmbedProvider))
      finding(
        "embed.provider",
        `Instance "${inst.id}" (${inst.component}) uses ${String(props.provider)}, which this site does not allow. Add it to embeds in createEnidApp and enidProxy.`,
        inst.id,
      );
    const childSlots: Record<string, readonly PlanNode[]> = {};
    for (const [slot, list] of Object.entries(inst.slots ?? {})) childSlots[slot] = Object.freeze(list.flatMap((i) => compile(i, depth)));
    return [Object.freeze({ id: inst.id, def, props: Object.freeze(props), slots: Object.freeze(childSlots) })];
  };

  const plan: Record<string, readonly PlanNode[]> = {};
  for (const [slot, list] of Object.entries(slots ?? {})) plan[slot] = Object.freeze(list.flatMap((i) => compile(i)));
  if (urlFindings.length) return { ok: false, findings: urlFindings };
  return { ok: true, plan: Object.freeze(plan) };
}

function renderNodes(nodes: readonly PlanNode[]): ReactNode {
  return nodes.map((n) => {
    const children: Record<string, ReactNode> = {};
    for (const [slot, list] of Object.entries(n.slots)) children[slot] = renderNodes(list);
    return createElement(Fragment, { key: n.id }, n.def.render(n.props, children) as ReactNode);
  });
}

/** Renders a compiled plan: one React node per top-level slot of the tree. */
export function renderPlan(plan: Plan): Record<string, ReactNode> {
  const out: Record<string, ReactNode> = {};
  for (const [slot, nodes] of Object.entries(plan)) out[slot] = renderNodes(nodes);
  return out;
}

/** compileTree and renderPlan together; throws RenderError, rendering nothing, if the tree is invalid. */
export function renderTree(
  registry: Registry,
  slots: Readonly<Record<string, readonly Instance[]>> | undefined,
  policy: SitePolicy,
): Record<string, ReactNode> {
  const compiled = compileTree(registry, slots, policy);
  if (!compiled.ok) throw new RenderError(compiled.findings);
  return renderPlan(compiled.plan);
}
