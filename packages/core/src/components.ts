/**
 * Component registry and tree validation (BUILD_PLAN M1-4; SPEC §7; threat T-05).
 *
 * - A registry holds component definitions by "id@version". Prop schemas must be z.object;
 *   validation rejects any prop the schema does not declare and any slot the definition does not
 *   declare. An unknown component, prop, or slot is rejected, never silently dropped.
 * - SafeUrl is the URL prop type: https:, mailto:, tel:, a same-site path, or an anchor. Nothing a
 *   browser would run as script (javascript:, data:, vbscript:) or read as another site (//host,
 *   /\host) gets through. PlainText is the text prop type; there is no HTML prop type.
 * - Drift (BUILD_PLAN M2-6; threat T-33): the host declares what it provides (hostManifest), and
 *   checkAgainstHost checks a whole version against it, so a graph that references a component
 *   the deployment does not have fails validation, not rendering.
 */
import { z } from "zod";
import type { ComponentDef, Finding, Id, Instance, NodeType } from "./contracts";
import { TREE_FIELD, TREE_TYPES, type JsonObject } from "./graph";

/* ------------------------------------------------------------------------------------------ */
/* Prop types                                                                                 */
/* ------------------------------------------------------------------------------------------ */

/** Control characters, whitespace, backslashes, and characters never legal unencoded in a URL (RFC 3986). */
// eslint-disable-next-line no-control-regex -- matching control characters is the point: they are refused
const UNSAFE_URL_CHARS = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f\u3000\ufeff\\"<>\x60]/;
/** https://host[:port] followed by a path, query, fragment, or nothing. No user@ before the host. */
const HTTPS_URL = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?([/?#]|$)/i;

/** Why a URL prop value is refused, or null if it is allowed. */
export function unsafeUrlReason(value: string): string | null {
  if (value.length === 0) return "it is empty";
  if (value.length > 2048) return "it is longer than 2048 characters";
  if (UNSAFE_URL_CHARS.test(value))
    return "it contains whitespace, control characters, quotes, angle brackets, backticks, or a backslash (percent-encode them)";
  if (value.startsWith("/")) return value.startsWith("//") ? "a path starting with // points to another site" : null;
  if (value.startsWith("#")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme === "https") return HTTPS_URL.test(value) ? null : "it is not a valid https: URL with a host";
  if (scheme === "mailto") return /^mailto:[^@\s"<>]+@[^@\s"<>]+$/i.test(value) ? null : "it is not a valid mailto: address";
  if (scheme === "tel") return /^tel:\+?[0-9().-]{3,32}$/i.test(value) ? null : "it is not a valid tel: number";
  return scheme
    ? `the ${scheme}: scheme is not allowed (use https:, mailto:, tel:, or a path starting with /)`
    : "it is a relative path; start same-site paths with /";
}

const urlSchema = (reasonOf: (v: string) => string | null, what: string) =>
  z.string().superRefine((v, ctx) => {
    const reason = reasonOf(v);
    if (reason) ctx.addIssue({ code: "custom", message: `${what} is refused because ${reason}.` });
  });

/** https:, mailto:, tel:, a same-site path (/...), or an anchor (#...). */
export const SafeUrl = urlSchema(unsafeUrlReason, "This URL").meta({ enidUrl: "link" });

/** An image source: https: or a same-site path. Hosts are checked against the site's allowlist at render. */
export const ImageUrl = urlSchema((v) => {
  const reason = unsafeUrlReason(v);
  if (reason) return reason;
  return /^(mailto|tel):/i.test(v) || v.startsWith("#") ? "images load only from https: or a same-site path" : null;
}, "This image URL").meta({ enidUrl: "image" });

/** "image" or "link" for a prop declared with ImageUrl or SafeUrl (optional or with a default), else undefined. */
export function urlKindOf(schema: z.ZodType): "image" | "link" | undefined {
  let s: z.ZodType = schema;
  while (s instanceof z.ZodOptional || s instanceof z.ZodDefault || s instanceof z.ZodNullable) s = s.unwrap() as z.ZodType;
  const kind = (s.meta() as { enidUrl?: unknown } | undefined)?.enidUrl;
  return kind === "image" || kind === "link" ? kind : undefined;
}

/** Host names as they appear in an allowlist: lowercase letters, digits, dots, dashes, optional :port. */
export const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;

/** Why an image URL is outside the allowlist, or null. Same-site paths are always allowed. */
export function imageHostReason(url: string, allowedHosts: readonly string[]): string | null {
  if (url.startsWith("/")) return null;
  const host = /^https:\/\/([^/?#]+)/i.exec(url)?.[1]?.toLowerCase();
  if (!host) return "it is not an https: URL";
  return allowedHosts.includes(host)
    ? null
    : `its host ${host} is not in the site's image hosts (${allowedHosts.join(", ") || "none"}). Add the host to the site's image hosts, or serve the image from this site.`;
}

/** Plain text, always rendered as text. There is no HTML prop type (AGENTS.md rule 12). */
export const PlainText = (max = 10_000) => z.string().max(max);

/* ------------------------------------------------------------------------------------------ */
/* Registry                                                                                   */
/* ------------------------------------------------------------------------------------------ */

const COMPONENT_ID = /^[a-z0-9][a-z0-9.-]*$/;
type ObjectDef = ComponentDef<unknown> & { props: z.ZodObject };

export interface Registry {
  /** The definition for "id@version", or undefined. */
  get(ref: string): ComponentDef<unknown> | undefined;
  /** Every registered "id@version", sorted. */
  refs(): string[];
}

export class RegistryError extends Error {
  override name = "RegistryError";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each definition has its own prop type
export function createRegistry(defs: readonly ComponentDef<any>[]): Registry {
  const byRef = new Map<string, ObjectDef>();
  for (const def of defs) {
    if (!COMPONENT_ID.test(def.id)) {
      throw new RegistryError(
        `Component id "${def.id}" is invalid. Use lowercase letters, digits, dots, and dashes, e.g. "marketing.hero".`,
      );
    }
    if (!Number.isInteger(def.version) || def.version < 1)
      throw new RegistryError(`Component "${def.id}" has version ${def.version}. Use a whole number from 1.`);
    if (!(def.props instanceof z.ZodObject)) {
      throw new RegistryError(
        `Component "${def.id}@${def.version}" must declare its props with z.object({...}), so unknown props can be rejected.`,
      );
    }
    const ref = `${def.id}@${def.version}`;
    if (byRef.has(ref)) throw new RegistryError(`Component "${ref}" is registered twice. Bump the version for a new definition.`);
    byRef.set(ref, def as ObjectDef);
  }
  return {
    get: (ref) => byRef.get(ref),
    refs: () => [...byRef.keys()].sort(),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Validation                                                                                 */
/* ------------------------------------------------------------------------------------------ */

/** Findings are capped so a large broken tree cannot produce a large report. */
const MAX_FINDINGS = 50;

/**
 * Checks every instance in a tree against the registry: the component exists, every prop is
 * declared and valid, and every slot is declared. Returns all findings, at most 50.
 */
export function validateTree(
  registry: Registry,
  slots: Readonly<Record<string, readonly Instance[]>> | undefined,
  nodeId?: string,
): Finding[] {
  const findings: Finding[] = [];
  const add = (code: string, message: string, instanceId: string) => {
    if (findings.length >= MAX_FINDINGS) return;
    const f: Finding = { level: "error", step: "structural", code, message, instanceId };
    if (nodeId !== undefined) f.nodeId = nodeId;
    findings.push(f);
  };

  const visit = (list: readonly Instance[]) => {
    for (const inst of list) {
      if (findings.length >= MAX_FINDINGS) return;
      const def = registry.get(inst.component) as ObjectDef | undefined;
      if (!def) {
        const id = inst.component.split("@")[0] ?? "";
        const known = registry.refs().filter((r) => r.startsWith(`${id}@`));
        add(
          "component.unknown",
          `Instance "${inst.id}" uses component "${inst.component}", which is not registered. ${known.length ? `Use ${known.join(" or ")}.` : "Register it, or use a registered component."}`,
          inst.id,
        );
      } else {
        const declared = Object.keys(def.props.shape);
        for (const key of Object.keys(inst.props)) {
          if (!declared.includes(key)) {
            add(
              "prop.unknown",
              `Instance "${inst.id}" (${inst.component}) has prop "${key}", which the component does not declare. Remove it, or use one of: ${declared.join(", ") || "(none)"}.`,
              inst.id,
            );
          }
        }
        const parsed = def.props.strict().safeParse(inst.props);
        if (!parsed.success) {
          for (const issue of parsed.error.issues) {
            if (issue.code === "unrecognized_keys") continue; // reported above, with the allowed names
            const at = issue.path.length ? `prop "${issue.path.join(".")}"` : "props";
            add("prop.invalid", `Instance "${inst.id}" (${inst.component}) ${at}: ${issue.message}`, inst.id);
          }
        }
        for (const slot of Object.keys(inst.slots ?? {})) {
          if (!def.slots?.includes(slot)) {
            add(
              "slot.unknown",
              `Instance "${inst.id}" (${inst.component}) has slot "${slot}", which the component does not accept. ${def.slots?.length ? `Use ${def.slots.join(" or ")}.` : "It takes no children."}`,
              inst.id,
            );
          }
        }
      }
      for (const children of Object.values(inst.slots ?? {})) visit(children);
    }
  };
  for (const list of Object.values(slots ?? {})) visit(list);
  return findings;
}

/* ------------------------------------------------------------------------------------------ */
/* Drift                                                                                      */
/* ------------------------------------------------------------------------------------------ */

/** What this deployment provides, declared by the host (SPEC §4, "Git and the graph"). */
export interface HostManifest {
  /** Every registered "id@version", sorted. */
  components: string[];
  /** Action ids, sorted. */
  actions: string[];
  /** Agents as "id@version", sorted (BUILD_PLAN M2-3). */
  agents: string[];
}

/** What else the host provides besides its components: from loadConventions().provides. */
export interface HostProvides {
  actions?: readonly string[];
  agents?: readonly string[];
}

export const hostManifest = (registry: Registry, provides: HostProvides = {}): HostManifest => ({
  components: registry.refs(),
  actions: [...(provides.actions ?? [])].sort(),
  agents: [...(provides.agents ?? [])].sort(),
});

/** Node types the drift check reads: component trees, and installed agents. */
export const DRIFT_TYPES: readonly NodeType[] = [...TREE_TYPES, "agent"];

/** One node of a version, as a whole-version check reads it. */
export interface ScannedNode {
  id: Id;
  type: NodeType;
  data: JsonObject;
}

/**
 * Checks every component tree in a version (every page and composite component node) against
 * this host's registry: each referenced component exists here, and its props and slots still
 * validate. Installed agent nodes must name an agent this host provides. Run before a version is served by this deployment for the first time: rollback,
 * preview, and the deploy check. At most 50 findings.
 */
export function checkAgainstHost(registry: Registry, nodes: readonly ScannedNode[], provides: HostProvides = {}): Finding[] {
  const findings: Finding[] = [];
  const agents = new Set(provides.agents ?? []);
  for (const node of [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (node.type === "agent") {
      // An installed agent names the agent it runs; this deployment must provide that exact one.
      const ref = node.data.agent;
      if (findings.length >= MAX_FINDINGS) return findings;
      if (typeof ref !== "string") {
        findings.push({
          level: "error",
          step: "structural",
          code: "agent.invalid",
          nodeId: node.id,
          message: `Agent node "${node.id}" must name its agent as "agent": "<id>@<version>".`,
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
    if (!TREE_TYPES.has(node.type)) continue;
    const slots = node.data[TREE_FIELD] as unknown as Record<string, Instance[]> | undefined;
    for (const f of validateTree(registry, slots, node.id)) {
      if (findings.length >= MAX_FINDINGS) return findings;
      findings.push(f);
    }
  }
  return findings;
}
