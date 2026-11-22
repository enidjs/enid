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
 */
import { NextResponse, type NextRequest } from "next/server";
import { contentSecurityPolicy, createNonce } from "@enid/react";

export interface EnidProxyOptions {
  /** The site's image hosts; the same list the renderer enforces (SitePolicy.imageHosts). */
  imageHosts?: readonly string[];
  /** Same-site path for violation reports. */
  reportPath?: string;
}

export function enidProxy(options: EnidProxyOptions = {}) {
  return function proxy(request: NextRequest): NextResponse {
    const nonce = createNonce();
    const csp = contentSecurityPolicy({
      nonce,
      imageHosts: options.imageHosts ?? [],
      ...(options.reportPath ? { reportPath: options.reportPath } : {}),
    });
    // Request headers reach server components only; NextResponse.next({ headers }) would expose them.
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set("Content-Security-Policy", csp);
    const response = NextResponse.next({ request: { headers: requestHeaders } });
    response.headers.set("Content-Security-Policy", csp);
    return response;
  };
}
