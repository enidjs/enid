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
}

/** Paths whose responses carry their own Content-Security-Policy. */
const OWN_POLICY = /^\/_enid\/edit(\/|$)/;

export function enidProxy(options: EnidProxyOptions = {}) {
  return function proxy(request: NextRequest): NextResponse {
    // Uploaded files (M3-6) carry their own stricter policy (default-src 'none'; sandbox) and no
    // page runs in them, so they get neither a page policy nor a session cookie.
    if (request.nextUrl.pathname.startsWith("/_enid/assets/")) return NextResponse.next();
    const nonce = createNonce();
    const csp = contentSecurityPolicy({
      nonce,
      imageHosts: options.imageHosts ?? [],
      embeds: options.embeds ?? [],
      ...(options.reportPath ? { reportPath: options.reportPath } : {}),
    });
    // Request headers reach server components only; NextResponse.next({ headers }) would expose them.
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set("Content-Security-Policy", csp);
    const response = NextResponse.next({ request: { headers: requestHeaders } });
    // The site editor sends its own, stricter policy (no script at all; its styles carry this
    // nonce): a policy set here would replace it.
    if (!OWN_POLICY.test(request.nextUrl.pathname)) response.headers.set("Content-Security-Policy", csp);
    if (!request.cookies.get(CSRF_COOKIE)) {
      response.cookies.set(CSRF_COOKIE, newCsrfToken(), { path: "/", secure: true, sameSite: "strict" });
    }
    return response;
  };
}
