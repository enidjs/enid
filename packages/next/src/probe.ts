/**
 * The API Monitor's page probe (BUILD_PLAN M3-11): every page of the published version is
 * compiled against this deployment's components and evaluated in process: every component
 * function is called with its props, down the whole tree, so a component that throws, or a tree
 * that no longer compiles, fails the check. No network, no request, no HTML renderer (Next.js
 * keeps react-dom/server out of app code; the primitives are plain functions without hooks).
 *
 * Forms, calculators, and facts are stand-ins here: they render only inside a request, and the
 * monitor checks them on their own (dry runs, test vectors). Client components (CLIENT_COMPONENTS
 * in @enidjs/react, such as the video player) are not called either: they use hooks, which run
 * only inside React's renderer, and they render in the browser. Their props were already checked
 * when the tree was compiled.
 */
import { isValidElement, type ReactNode } from "react";
import {
  buildComposites,
  CALCULATOR_COMPONENT,
  FACT_COMPONENT,
  FORM_COMPONENT,
  type ComponentDef,
  type Instance,
  type JsonObject,
  type MonitorResult,
  type NodeType,
  type Registry,
} from "@enidjs/core";
import { CLIENT_COMPONENTS, renderTree, type SitePolicy } from "@enidjs/react";

const STAND_INS = new Set([FORM_COMPONENT, CALCULATOR_COMPONENT, FACT_COMPONENT]);

/** Calls every function component in a tree with its props, as rendering would. */
async function evaluate(node: unknown, depth = 0): Promise<void> {
  if (depth > 500 || node === null || node === undefined || typeof node !== "object") return;
  if (node instanceof Promise) return evaluate(await node, depth + 1);
  if (Array.isArray(node)) {
    for (const child of node) await evaluate(child, depth + 1);
    return;
  }
  if (!isValidElement(node)) return;
  const { type, props } = node as { type: unknown; props: { children?: ReactNode } };
  if (CLIENT_COMPONENTS.has(type)) return; // rendered in the browser; see the comment at the top
  if (typeof type === "function") await evaluate((type as (p: unknown) => unknown)(props), depth + 1);
  else await evaluate(props.children, depth + 1);
}

export function pageProbe(base: Registry, policy: SitePolicy) {
  return async (_version: string, nodes: readonly { id: string; type: NodeType; data: JsonObject }[]): Promise<MonitorResult[]> => {
    const components = nodes.filter((n) => n.type === "component");
    const built = components.length ? buildComposites(base, components).registry : base;
    const registry: Registry = {
      get: (ref) => {
        const def = built.get(ref);
        return def && STAND_INS.has(ref) ? ({ ...def, render: () => null } as ComponentDef<unknown>) : def;
      },
      refs: () => built.refs(),
    };
    const out: MonitorResult[] = [];
    for (const page of nodes.filter((n) => n.type === "page")) {
      const started = Date.now();
      const problems: string[] = [];
      try {
        const slots = (page.data as { slots?: Record<string, Instance[]> }).slots;
        await evaluate(Object.values(renderTree(registry, slots, policy)));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        problems.push(`Page "${page.id}" does not render: ${message.slice(0, 300)}. Fix the component or the page.`);
      }
      out.push({ kind: "page", target: `render:${page.id}`, ok: problems.length === 0, problems, ms: Date.now() - started });
    }
    return out;
  };
}
