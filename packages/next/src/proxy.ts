/**
 * The Content-Security-Policy proxy (BUILD_PLAN M1-5, M1-6; Next.js 16 proxy.ts convention).
 *
 * A fresh nonce per request. Next.js reads the Content-Security-Policy request header, extracts
 * the nonce, and applies it to its own scripts (guides/content-security-policy.md); the response
 * carries the same policy. Use it in the app's proxy.ts:
 *
 *   export const proxy = enidProxy({ imageHosts: ["cdn.example.com"] });
 *   export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
 *
 * (Next.js requires the matcher to be a static constant in the app's own file.)
 *
 * It also gives each browser session its cross-site token (BUILD_PLAN M2-5; threat T-06): a
 * __Host-enid-csrf cookie, Secure and SameSite=Strict, readable by the site's own script, which
 * echoes it in the X-Enid-CSRF header on mutations. Secure cookies work on http://localhost.
 *
 * And Strict-Transport-Security, when the site is known to be served over HTTPS: in production,
 * with a public address (resource, or ENID_RESOURCE) that is https://. The default is a year for
 * the site's own name, without includeSubDomains (a custom domain's other names are not this
 * site's to bind). `hsts` changes it or turns it off; behind a proxy that sets it, it is replaced
 * there. Browsers ignore it on plain HTTP.
 */
import { NextResponse, type NextRequest } from "next/server";
import { contentSecurityPolicy, createNonce, type EmbedProvider } from "@enidjs/react";
import { CSRF_COOKIE, newCsrfToken } from "@enidjs/server";

export interface EnidProxyOptions {
  /** The site's image hosts; the same list the renderer enforces (SitePolicy.imageHosts). */
  imageHosts?: readonly string[];
  /** Video players embed@1 may frame (M3-14): the same list as createEnidApp's embeds. Without it, no frames. */
  embeds?: readonly EmbedProvider[];
  /** Same-site path for violation reports. */
  reportPath?: string;
  /**
   * Strict-Transport-Security. Default: on in production when the public address is https://
   * ("max-age=31536000"). false: never. true: always, as the default. An object sets it; preload
   * needs includeSubDomains and at least a year.
   */
  hsts?: boolean | HstsOptions;
  /** The site's public address, as createEnidApp's resource. Default ENID_RESOURCE. */
  resource?: string;
}

export interface HstsOptions {
  /** Seconds. Default 31536000 (a year). */
  maxAge?: number;
  includeSubDomains?: boolean;
  preload?: boolean;
}

const YEAR = 31536000;
const envOf = () => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

/**
 * The Strict-Transport-Security value the proxy sends, or null for none. Checked once, when the
 * proxy is made: a setting that cannot work is an error that says what to change.
 */
export function hstsHeader(hsts: EnidProxyOptions["hsts"], resource: string | undefined, production: boolean): string | null {
  if (hsts === false) return null;
  if (hsts === undefined) {
    if (!production || !resource?.trim().toLowerCase().startsWith("https://")) return null;
    return `max-age=${YEAR}`;
  }
  const o: HstsOptions = hsts === true ? {} : hsts;
  for (const key of Object.keys(o))
    if (!["maxAge", "includeSubDomains", "preload"].includes(key))
      throw new Error(`enidProxy: hsts has an unknown setting "${key}". Use maxAge, includeSubDomains, and preload.`);
  const maxAge = o.maxAge ?? YEAR;
  if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 2 * YEAR)
    throw new Error(`enidProxy: hsts.maxAge is ${String(maxAge)}. Give whole seconds from 0 to ${2 * YEAR} (two years).`);
  if (o.preload && (!o.includeSubDomains || maxAge < YEAR))
    throw new Error(
      "enidProxy: hsts.preload needs includeSubDomains: true and a maxAge of at least 31536000 (a year), as the preload list requires.",
    );
  return [`max-age=${maxAge}`, ...(o.includeSubDomains ? ["includeSubDomains"] : []), ...(o.preload ? ["preload"] : [])].join("; ");
}

/**
 * Paths whose responses carry their own Content-Security-Policy: the site editor, and Enid Auth's
 * pages, whose one script is a file of this site (script-src 'self'), which the page policy below,
 * nonces only, would block.
 */
const OWN_POLICY = /^\/_enid\/(?:(?:edit|sign-in)(?:\/|$)|account$)/;
/** And the pages that connect an agent: a form there leads back to the agent, which 'self' alone forbids. */
const CONNECT_POLICY = /^\/_enid\/connect(\/|$)/;

export function enidProxy(options: EnidProxyOptions = {}) {
  const env = envOf();
  const sts = hstsHeader(options.hsts, options.resource ?? env.ENID_RESOURCE, env.NODE_ENV === "production");
  const secure = (response: NextResponse): NextResponse => {
    if (sts) response.headers.set("Strict-Transport-Security", sts);
    return response;
  };
  return function proxy(request: NextRequest): NextResponse {
    // Uploaded files (M3-6) carry their own stricter policy (default-src 'none'; sandbox) and no
    // page runs in them, so they get neither a page policy nor a session cookie.
    if (request.nextUrl.pathname.startsWith("/_enid/assets/")) return secure(NextResponse.next());
    const nonce = createNonce();
    const csp = contentSecurityPolicy({
      nonce,
      imageHosts: options.imageHosts ?? [],
      embeds: options.embeds ?? [],
      ...(options.reportPath ? { reportPath: options.reportPath } : {}),
      // React needs eval in development only (error stacks); production stays strict.
      development: env.NODE_ENV === "development",
    });
    // Request headers reach server components only; NextResponse.next({ headers }) would expose them.
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set("Content-Security-Policy", csp);
    // A first visit gets its token now. A page load (GET or HEAD) carries it too, so the page
    // rendered for it can put it in its record forms (Track A2) without a second load; any other
    // request is left as sent, so a cookie-less client (the CLI, a bearer token) stays cookie-less
    // to the cross-site check.
    const csrf = request.cookies.get(CSRF_COOKIE) ? null : newCsrfToken();
    if (csrf && (request.method === "GET" || request.method === "HEAD")) {
      const jar = request.headers.get("cookie");
      requestHeaders.set("cookie", `${jar ? `${jar}; ` : ""}${CSRF_COOKIE}=${csrf}`);
    }
    const response = NextResponse.next({ request: { headers: requestHeaders } });
    // The site editor (no script at all; its styles carry this nonce) and Enid Auth's pages (one
    // script, from this site) send their own, stricter policies: one set here would replace them.
    const { pathname } = request.nextUrl;
    if (!OWN_POLICY.test(pathname) && !CONNECT_POLICY.test(pathname)) response.headers.set("Content-Security-Policy", csp);
    if (csrf) response.cookies.set(CSRF_COOKIE, csrf, { path: "/", secure: true, sameSite: "strict" });
    return secure(response);
  };
}
