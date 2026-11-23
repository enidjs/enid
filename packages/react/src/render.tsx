/**
 * Page renderer (BUILD_PLAN M1-5; SPEC §5.6; threat T-05).
 *
 * compileTree validates a whole page or component tree first and turns it into a frozen render
 * plan, or returns every finding. Nothing is rendered from a tree with a single finding: no
 * partial pages, no silently dropped instance. Props in the plan are the schema's parsed output,
 * so defaults are applied and nothing unparsed reaches a component. Image URL props must be a
 * same-site path or on the site's image hosts (the same list the Content-Security-Policy uses).
 *
 * A plan depends only on the tree, so a host compiles it once per version and reuses it.
 */
import { createElement, Fragment, type ReactNode } from "react";
import { imageHostReason, urlKindOf, validateTree, type ComponentDef, type Finding, type Instance, type Registry } from "@enidjs/core";
import type { z } from "zod";

export interface SitePolicy {
  /** Hosts images may load from besides this site, e.g. "cdn.example.com". Also feeds img-src in the CSP. */
  imageHosts: readonly string[];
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
  const compile = (inst: Instance): PlanNode => {
    const def = registry.get(inst.component);
    if (!def) throw new Error(`unreachable: ${inst.component} passed validation`);
    const schema = def.props as unknown as ObjectSchema;
    const props = schema.strict().parse(inst.props) as Record<string, unknown>;
    for (const [key, field] of Object.entries(schema.shape)) {
      const value = props[key];
      if (typeof value !== "string" || urlKindOf(field) !== "image") continue;
      const reason = imageHostReason(value, policy.imageHosts);
      if (reason) {
        const f: Finding = {
          level: "error",
          step: "structural",
          code: "url.host",
          message: `Instance "${inst.id}" (${inst.component}) prop "${key}" is refused because ${reason}`,
          instanceId: inst.id,
        };
        if (nodeId !== undefined) f.nodeId = nodeId;
        urlFindings.push(f);
      }
    }
    const childSlots: Record<string, readonly PlanNode[]> = {};
    for (const [slot, list] of Object.entries(inst.slots ?? {})) childSlots[slot] = Object.freeze(list.map(compile));
    return Object.freeze({ id: inst.id, def, props: Object.freeze(props), slots: Object.freeze(childSlots) });
  };

  const plan: Record<string, readonly PlanNode[]> = {};
  for (const [slot, list] of Object.entries(slots ?? {})) plan[slot] = Object.freeze(list.map(compile));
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
