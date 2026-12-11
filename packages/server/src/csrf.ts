/**
 * Cross-site request protection for mutation routes (BUILD_PLAN M2-5; threat T-06; acceptance A2.5).
 *
 * Three layers, all required for a browser request that can carry ambient credentials:
 * 1. SameSite cookies. Enid's own cookies are SameSite (this token is Strict); the host's session
 *    cookie should be Lax or Strict.
 * 2. Origin. A browser request to a mutation route must come from this site: Sec-Fetch-Site, when
 *    sent, must be "same-origin", and Origin must be this site's origin (or one the host lists).
 * 3. A per-session token. The proxy gives each browser session a random token in a
 *    __Host-enid-csrf cookie (Secure, Path=/, SameSite=Strict, so no subdomain can plant one).
 *    The site's own script echoes it in the X-Enid-CSRF header; another site can neither read the
 *    cookie nor set the header. A request that carries cookies must carry a matching header.
 *
 * A request with no cookies, no Origin, and no Sec-Fetch-Site is not from a browser and carries no
 * ambient credentials (the CLI and MCP use bearer tokens); it is left to authentication.
 * Safe methods (GET, HEAD, OPTIONS) must not change state and are not checked.
 */
import { readCookie } from "./auth";

export const CSRF_COOKIE = "__Host-enid-csrf";
/**
 * The approvals page's own form token (M4-5). SameSite=Lax, so it is sent when a person opens the
 * page from the digest's link in their mail or chat (a top-level navigation from another site),
 * and not on a post from another site. HttpOnly: only the page's forms carry it, in a hidden field.
 * It is apart from __Host-enid-csrf, which the site's own script must be able to read.
 */
export const APPROVALS_COOKIE = "__Host-enid-approvals";
export const CSRF_HEADER = "x-enid-csrf";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface CrossSiteOptions {
  /** Other origins allowed to call mutation routes from a browser, e.g. "https://admin.example.com". */
  allowedOrigins?: readonly string[];
}

export type CrossSiteResult = { ok: true } | { ok: false; reason: string; message: string };

/** 32 random bytes, base64url: the per-session token. */
export function newCsrfToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Compares two strings in time that depends only on their length. */
function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The host the browser addressed: X-Forwarded-Host behind a proxy, else Host, else the URL's.
 * A cross-site page cannot set any of these (custom headers need a CORS preflight Enid never grants).
 */
function addressedHost(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("host") || new URL(request.url).host;
}

/** Whether an Origin header names this site (or a listed origin). Shared with the MCP endpoints. */
export function originAllowed(origin: string, request: Request, allowed: readonly string[]): boolean {
  if (allowed.includes(origin)) return true;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false; // includes "null"
  }
  if (o.host !== addressedHost(request)) return false;
  // https always; plain http only when the server itself is on http (development).
  return o.protocol === "https:" || (o.protocol === "http:" && new URL(request.url).protocol === "http:");
}

/** Whether a request may reach a mutation route. Run it before authentication. */
export function checkCrossSite(request: Request, options: CrossSiteOptions = {}): CrossSiteResult {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return { ok: true };
  const cookies = request.headers.get("cookie");
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (cookies === null && origin === null && site === null) return { ok: true };

  const refuse = (reason: string, message: string): CrossSiteResult => ({ ok: false, reason, message });
  if (site !== null && site !== "same-origin") {
    return refuse(
      "cross_site",
      `This request came from another site (Sec-Fetch-Site: ${site}). Mutation routes accept requests from this site's own pages; from elsewhere, use a bearer token (the CLI or MCP).`,
    );
  }
  if (origin === null) {
    return refuse("origin_missing", "This browser request has no Origin header. Send mutations with fetch() from this site's own pages.");
  }
  if (!originAllowed(origin, request, options.allowedOrigins ?? [])) {
    return refuse(
      "origin_mismatch",
      `Requests from ${origin.slice(0, 100)} may not change this site. Call from this site's own pages, or add the origin to allowedOrigins.`,
    );
  }
  if (cookies !== null) {
    const cookie = readCookie(request, CSRF_COOKIE) ?? "";
    const header = request.headers.get(CSRF_HEADER) ?? "";
    if (!TOKEN.test(cookie) || !sameToken(cookie, header)) {
      return refuse(
        "csrf_token",
        `Send the value of the ${CSRF_COOKIE} cookie in the ${CSRF_HEADER} header. The cookie is set on any page of this site; load one first if it is missing.`,
      );
    }
  }
  return { ok: true };
}

/**
 * Whether a plain HTML form post may reach /_enid/forms (BUILD_PLAN M3-2). Such a form cannot
 * send a header, so the per-session token is not asked for; everything else is: a browser post
 * must come from this site (Sec-Fetch-Site same-origin when sent, and an allowed Origin). A
 * request with no browser signals at all (no cookies, no Origin, no Sec-Fetch-Site) is let
 * through, as for every route; the form's honeypot and rate limit apply to it like any other.
 */
export function checkFormPost(request: Request, options: CrossSiteOptions = {}): CrossSiteResult {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return { ok: true };
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (request.headers.get("cookie") === null && origin === null && site === null) return { ok: true };
  if (site !== null && site !== "same-origin")
    return {
      ok: false,
      reason: "cross_site",
      message: `This form was sent from another site (Sec-Fetch-Site: ${site}). Fill it in on this site's own page.`,
    };
  if (origin === null)
    return { ok: false, reason: "origin_missing", message: "This form post has no Origin header. Fill it in on this site's own page." };
  if (!originAllowed(origin, request, options.allowedOrigins ?? []))
    return {
      ok: false,
      reason: "origin_mismatch",
      message: `Forms on ${origin.slice(0, 100)} may not post to this site. Fill it in on this site's own page.`,
    };
  return { ok: true };
}

/**
 * Whether a plain HTML form post from a signed-in person may change the site (the approvals page,
 * M4-5): everything checkFormPost asks, and the per-session token too, sent in a hidden form field
 * (a form cannot set a header) and compared with the __Host-enid-approvals cookie. A cross-site page can
 * neither read the cookie nor guess the token. Unlike checkFormPost, a post with no browser signals
 * is refused: this route is only for a person's own browser.
 */
export function checkFormToken(request: Request, field: string | null, options: CrossSiteOptions = {}): CrossSiteResult {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return { ok: true };
  if (request.headers.get("origin") === null && request.headers.get("sec-fetch-site") === null)
    return {
      ok: false,
      reason: "origin_missing",
      message: "Approve or reject from the approvals page in your browser, or use the API with a token.",
    };
  const posted = checkFormPost(request, options);
  if (!posted.ok) return posted;
  const cookie = readCookie(request, APPROVALS_COOKIE) ?? "";
  if (!TOKEN.test(cookie) || field === null || !sameToken(cookie, field))
    return {
      ok: false,
      reason: "csrf_token",
      message: "This form's session token does not match. Reload the approvals page and try again.",
    };
  return { ok: true };
}

/**
 * Whether a plain HTML form post from a signed-in visitor may change their own records (Track A2:
 * POST /_enid/records/<op>): everything checkFormPost asks, and the per-session token, sent in a
 * hidden "csrf" field (a form cannot set a header) and compared with the __Host-enid-csrf cookie
 * (SameSite=Strict, so another site's post never carries it). Like checkFormToken, a post with no
 * browser signals is refused: these routes are for a visitor's own browser.
 */
export function checkRecordPost(request: Request, field: string | null, options: CrossSiteOptions = {}): CrossSiteResult {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return { ok: true };
  if (request.headers.get("origin") === null && request.headers.get("sec-fetch-site") === null)
    return {
      ok: false,
      reason: "origin_missing",
      message: "Change your records from this site's own pages in your browser, or call the records actions with a session.",
    };
  const posted = checkFormPost(request, options);
  if (!posted.ok) return posted;
  const cookie = readCookie(request, CSRF_COOKIE) ?? "";
  if (!TOKEN.test(cookie) || field === null || !sameToken(cookie, field))
    return { ok: false, reason: "csrf_token", message: "This form's session token does not match. Reload the page and try again." };
  return { ok: true };
}
