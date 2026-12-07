/**
 * The preview cookie (third audit, N2; SECURITY-MODEL T-07a): which unpublished version a browser
 * previews, sealed so that only this site, for this previewer, made it.
 *
 * Next's draft mode is not enough on its own. Its bypass cookie holds the build's previewModeId,
 * which `next build` writes into .next/server/preview-props.json: every site that runs the same
 * build (the hosted site image builds once) accepts the same bypass cookie, and the version cookie
 * beside it was a plain version id anyone could write.
 *
 * So the version cookie is `<payload>.<mac>`: the version, who opened the preview (a session, an
 * operator token, or the host's authorizePreview), and an expiry, with an HMAC-SHA256 under a key
 * derived from this site's secret and project id. A cookie from another site, another key, or with
 * any byte changed does not open. Opening it is not enough either: every preview render checks the
 * previewer again (site.tsx), so a revoked session or token ends the preview at once.
 */
import { z } from "zod";
import { ActorType, Id, VersionId, type ActorRef } from "@enidjs/core";

/** How long one preview lasts before the link must be opened again. */
export const PREVIEW_TTL_MS = 8 * 60 * 60 * 1000;
const LABEL = "enid preview cookie v1";
const MAX_COOKIE = 1024;

const Actor = z.object({ type: ActorType.exclude(["system", "app"]), id: Id, session: Id.optional(), token: Id.optional() }).strict();
const Binding = z.discriminatedUnion("kind", [
  /** A signed-in session: the same session must make each request, and decide() must still allow it. */
  z.object({ kind: z.literal("session"), actor: Actor }).strict(),
  /** An operator token in the header (enid preview --visual): the token must still be valid and allowed. */
  z.object({ kind: z.literal("token"), actor: Actor.required({ token: true }) }).strict(),
  /** The host's own authorizePreview, asked again on each request. */
  z.object({ kind: z.literal("host") }).strict(),
]);
const Claim = z.object({ v: VersionId, b: Binding, e: z.number().int().positive() }).strict();

/** Who opened the preview; checked again on every preview render. */
export type PreviewBinding =
  { kind: "session"; actor: ActorRef } | { kind: "token"; actor: ActorRef & { token: string } } | { kind: "host" };

export interface PreviewClaim {
  version: string;
  binding: PreviewBinding;
  /** When it stops opening, ms since the epoch. */
  expiresAt: number;
}

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
function fromB64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
    return new Uint8Array(Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/**
 * This process's random key for a project, made once. Kept on globalThis because Next bundles route
 * handlers and pages separately, each with its own copy of this module: the key the preview route
 * seals with must be the one the page opens with.
 */
function processKey(projectId: string): Uint8Array<ArrayBuffer> {
  const g = globalThis as { [k: symbol]: Map<string, Uint8Array<ArrayBuffer>> | undefined };
  const keys = (g[Symbol.for("enid.previewKeys")] ??= new Map());
  let key = keys.get(projectId);
  if (!key) keys.set(projectId, (key = crypto.getRandomValues(new Uint8Array(32))));
  return key;
}

/**
 * Seals and opens preview cookies for one site. `secret` is this site's secret material (32 or more
 * characters); the key is derived from it with this cookie's own label and the project id, so it is
 * never the secret itself. Without one, a random key for this process (and project): previews then
 * end when the process restarts and do not carry across instances (set ENID_PREVIEW_SECRET for several).
 */
export function previewCookies(options: { projectId: string; secret?: string; now?: () => number; ttlMs?: number }) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? PREVIEW_TTL_MS;
  if (options.secret !== undefined && options.secret.length < 32)
    throw new Error(
      "The preview secret is shorter than 32 characters. Set ENID_PREVIEW_SECRET to a long random value: openssl rand -base64 32.",
    );
  const material = options.secret !== undefined ? enc.encode(options.secret) : processKey(options.projectId);
  const key = (async () => {
    const root = await crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const derived = new Uint8Array(await crypto.subtle.sign("HMAC", root, enc.encode(`${LABEL}\0${options.projectId}`)));
    return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  })();
  const signed = (payload: string) => enc.encode(`${LABEL}\0${options.projectId}\0${payload}`);

  return {
    ttlMs,
    /** The cookie value for this version and previewer. */
    async seal(version: string, binding: PreviewBinding): Promise<string> {
      const claim = Claim.parse({ v: version, b: binding, e: now() + ttlMs });
      const payload = b64url(enc.encode(JSON.stringify(claim)));
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await key, signed(payload)));
      return `${payload}.${b64url(mac)}`;
    },
    /** What a cookie claims, if this site sealed it and it has not expired; else null. */
    async open(value: string | null | undefined): Promise<PreviewClaim | null> {
      if (!value || value.length > MAX_COOKIE) return null;
      const parts = value.split(".");
      if (parts.length !== 2) return null;
      const [payload, mac] = parts as [string, string];
      const macBytes = fromB64url(mac);
      if (!macBytes || macBytes.length !== 32) return null;
      // Checked before anything in the payload is read (constant time, by WebCrypto).
      if (!(await crypto.subtle.verify("HMAC", await key, macBytes, signed(payload)))) return null;
      const raw = fromB64url(payload);
      if (!raw) return null;
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return null;
      }
      const claim = Claim.safeParse(json);
      if (!claim.success || claim.data.e <= now()) return null;
      return { version: claim.data.v, binding: claim.data.b as PreviewBinding, expiresAt: claim.data.e };
    },
  };
}

export type PreviewCookies = ReturnType<typeof previewCookies>;
