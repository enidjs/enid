/**
 * Redirect nodes (BUILD_PLAN M3-6; threat T-32).
 *
 * A redirect node's id is "redirect:" + the path it answers, like a route's: "redirect:/old-pricing",
 * with data { "to": "/pricing" } or { "to": "https://shop.example.com/", "permanent": false }.
 *
 * - A target is a path on this site, or an https:// address on a host the deployment allows
 *   (SitePolicy.redirectHosts, in code, so the graph cannot widen it). Anything else is refused:
 *   another scheme, a protocol-relative "//host", a backslash, credentials or a port in the URL,
 *   whitespace or control characters. The host re-checks the target on every request.
 * - A path is either a page (a route) or a redirect, never both.
 * - No chains: a redirect's target may not itself be a redirect, so a visitor makes one hop and a
 *   loop cannot form. Point it at the final destination instead.
 * - Permanent by default (308); "permanent": false gives a temporary one (307).
 */
import { z } from "zod";
import { unsafeUrlReason } from "./components";
import type { Finding, Id, NodeType } from "./contracts";

export const REDIRECT_PREFIX = "redirect:";
const ROUTE_PREFIX = "route:";

export const RedirectData = z
  .object({
    /** A path on this site ("/pricing"), or https:// on an allowed host. */
    to: z.string().min(1).max(2000),
    /** Default true: 308. false: 307. */
    permanent: z.boolean().optional(),
  })
  .strict();
export type RedirectData = z.infer<typeof RedirectData>;

/** A request path as routes and redirects use it: "/", or "/a/b" without a trailing slash. */
export function isSitePath(path: string): boolean {
  if (path === "/") return true;
  if (!path.startsWith("/") || path.length > 120 || path.endsWith("/") || path.includes("//")) return false;
  if (!/^[A-Za-z0-9._~\-/]+$/.test(path)) return false;
  return !path.split("/").some((s) => s === "." || s === "..");
}

export type RedirectTarget = { ok: true; location: string; path: string | null } | { ok: false; error: string };

/**
 * Where a redirect may send a visitor: the location to send, and the site path when it stays on
 * this site. allowedHosts are exact hostnames, e.g. "shop.example.com".
 */
export function redirectTarget(to: string, allowedHosts: readonly string[]): RedirectTarget {
  const advice = `A redirect goes to a path on this site, like /pricing, or to https:// on an allowed host${
    allowedHosts.length ? ` (${allowedHosts.join(", ")})` : " (none are allowed: add hosts to SitePolicy.redirectHosts in code)"
  }.`;
  const shown = String(to).slice(0, 80);
  if (typeof to !== "string") return { ok: false, error: `The target is not text. ${advice}` };
  // The URL prop rules first: no whitespace, control characters, quotes, angle brackets, or backslashes.
  const unsafe = unsafeUrlReason(to);
  if (unsafe) return { ok: false, error: `"${shown}" is refused because ${unsafe}. ${advice}` };
  if (to.startsWith("/")) {
    const cut = to.search(/[?#]/);
    const rawPath = cut === -1 ? to : to.slice(0, cut);
    const path = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") || "/" : rawPath;
    return { ok: true, location: path + (cut === -1 ? "" : to.slice(cut)), path };
  }
  const m = /^https:\/\/([a-z0-9.-]+)(:[0-9]+)?(?:[/?#]|$)/i.exec(to);
  if (!m) return { ok: false, error: `"${shown}" is not a path on this site or an https:// address. ${advice}` };
  if (m[2]) return { ok: false, error: `"${shown}" names a port. ${advice}` };
  const host = (m[1] as string).toLowerCase();
  if (!allowedHosts.includes(host)) return { ok: false, error: `${host} is not an allowed host. ${advice}` };
  return { ok: true, location: to, path: null };
}

const finding = (nodeId: Id, code: string, message: string): Finding => ({ level: "error", step: "structural", code, message, nodeId });

/**
 * Checks the redirects (and routes) a change touches. `nodes` are the version's routes and
 * redirects after the change; `check` names the ones the change touches.
 */
export function redirectFindings(
  nodes: readonly { id: Id; type: NodeType; data: unknown }[],
  check: readonly Id[],
  allowedHosts: readonly string[],
): Finding[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const redirects = nodes.filter((n) => n.type === "redirect");
  const out: Finding[] = [];
  for (const id of check) {
    const n = byId.get(id);
    if (!n) continue;
    if (n.type === "route") {
      const path = id.startsWith(ROUTE_PREFIX) ? id.slice(ROUTE_PREFIX.length) : null;
      if (path !== null && byId.has(REDIRECT_PREFIX + path))
        out.push(
          finding(
            id,
            "redirect.conflict",
            `The path ${path} has a page and a redirect. Remove one: "${REDIRECT_PREFIX + path}" or "${id}".`,
          ),
        );
      continue;
    }
    if (n.type !== "redirect") continue;
    const path = id.startsWith(REDIRECT_PREFIX) ? id.slice(REDIRECT_PREFIX.length) : "";
    if (!isSitePath(path)) {
      out.push(
        finding(id, "redirect.id", `A redirect's id is "redirect:" and the path it answers, like "redirect:/old-pricing"; "${id}" is not.`),
      );
      continue;
    }
    const p = RedirectData.safeParse(n.data);
    if (!p.success) {
      const i = p.error.issues[0];
      out.push(
        finding(
          id,
          "redirect.invalid",
          `Redirect "${id}" ${i?.path.join(".") || "(data)"}: ${i?.message ?? "not valid"}. Send {"to": "/new-path"}.`,
        ),
      );
      continue;
    }
    const t = redirectTarget(p.data.to, allowedHosts);
    if (!t.ok) {
      out.push(finding(id, "redirect.target", `Redirect "${id}": ${t.error}`));
      continue;
    }
    if (byId.has(ROUTE_PREFIX + path))
      out.push(
        finding(id, "redirect.conflict", `The path ${path} has a page and a redirect. Remove one: "${id}" or "${ROUTE_PREFIX + path}".`),
      );
    if (t.path === path) out.push(finding(id, "redirect.loop", `Redirect "${id}" points at its own path.`));
    else if (t.path !== null && byId.get(REDIRECT_PREFIX + t.path)?.type === "redirect")
      out.push(
        finding(id, "redirect.chain", `Redirect "${id}" goes to ${t.path}, which is itself a redirect. Point it at the final destination.`),
      );
    // Redirects that already point here would become chains.
    for (const other of redirects) {
      if (other.id === id) continue;
      const o = RedirectData.safeParse(other.data);
      const ot = o.success ? redirectTarget(o.data.to, allowedHosts) : null;
      if (ot?.ok && ot.path === path)
        out.push(
          finding(
            id,
            "redirect.chain",
            `Redirect "${other.id}" points at ${path}, so a redirect here makes a chain. Point "${other.id}" at the final destination too.`,
          ),
        );
    }
  }
  return out;
}
