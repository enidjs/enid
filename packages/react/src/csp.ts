/**
 * Content-Security-Policy with per-request nonces (BUILD_PLAN M1-5; threat T-05).
 *
 * Scripts run only with this response's nonce ('strict-dynamic' lets them load what they need);
 * there is no 'unsafe-inline' and no 'unsafe-eval' outside development. In development only (the
 * policy Next.js's own guide gives for development), two things relax: script-src adds
 * 'unsafe-eval', which React uses there to rebuild server error stacks in the browser (without
 * it every page shows a false "eval() is not supported" error); and style-src allows
 * 'unsafe-inline' in place of the nonce, because Next's dev tools (the badge and error overlay)
 * inject <style> elements without one and otherwise render unstyled. A nonce would cancel
 * 'unsafe-inline', so the development style-src has none. Neither applies in production, tests,
 * or when NODE_ENV is unset. Images load from this site and the site's image
 * hosts, the same list the renderer enforces. No plugins, no frames, no <base> rewriting, and no
 * framing of the site by others. Every value going into the header is validated, so a host name
 * cannot inject a directive.
 */
import { HOST } from "@enidjs/core";
import { EMBED_HOSTS, EMBED_PROVIDERS, type EmbedProvider } from "./embed-hosts";

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const NONCE = /^[A-Za-z0-9+/]{22,}={0,2}$/;

function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const [a = 0, b = 0, c = 0] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    const n = (a << 16) | (b << 8) | c;
    out += BASE64.charAt((n >> 18) & 63) + BASE64.charAt((n >> 12) & 63);
    out += i + 1 < bytes.length ? BASE64.charAt((n >> 6) & 63) : "=";
    out += i + 2 < bytes.length ? BASE64.charAt(n & 63) : "=";
  }
  return out;
}

interface WebCrypto {
  getRandomValues<T extends Uint8Array>(array: T): T;
}

/** A fresh nonce for one response: 128 random bits, base64. Never reuse it across responses. */
export function createNonce(): string {
  const crypto = (globalThis as { crypto?: WebCrypto }).crypto;
  if (!crypto?.getRandomValues)
    throw new Error("createNonce needs the Web Crypto API (globalThis.crypto). Run on Node 20+ or an edge runtime.");
  return base64(crypto.getRandomValues(new Uint8Array(16)));
}

export interface CspOptions {
  nonce: string;
  /** The site's image hosts (SitePolicy.imageHosts). */
  imageHosts?: readonly string[];
  /** Video players embed@1 may frame (SitePolicy.embeds); without them, no frames at all. */
  embeds?: readonly EmbedProvider[];
  /** Same-site path that receives violation reports, e.g. "/_enid/csp-report". */
  reportPath?: string;
  /**
   * Development only (NODE_ENV === "development"): adds 'unsafe-eval' to script-src (React's
   * error stacks) and lets style-src allow inline styles (Next's dev tools). Never set it in
   * production.
   */
  development?: boolean;
}

export class CspError extends Error {
  override name = "CspError";
}

/** The Content-Security-Policy header value for one response. */
export function contentSecurityPolicy({ nonce, imageHosts = [], embeds = [], reportPath, development = false }: CspOptions): string {
  if (!NONCE.test(nonce)) throw new CspError("The nonce must be base64 from createNonce(); create a new one for every response.");
  for (const host of imageHosts) {
    if (!HOST.test(host))
      throw new CspError(`Image host "${host}" is not a plain host name. Use lowercase host names like "cdn.example.com".`);
  }
  for (const p of embeds) {
    if (!(EMBED_PROVIDERS as readonly string[]).includes(p))
      throw new CspError(`Embed provider "${String(p)}" is not one Enid can frame. Use ${EMBED_PROVIDERS.join(", ")}.`);
  }
  const frames = EMBED_PROVIDERS.filter((p) => embeds.includes(p)).map((p) => EMBED_HOSTS[p]);
  if (reportPath !== undefined && !/^\/[A-Za-z0-9/_.-]*$/.test(reportPath)) {
    throw new CspError(`reportPath must be a same-site path of letters, digits, "/", "_", ".", and "-".`);
  }
  const directives = [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'${development === true ? " 'unsafe-eval'" : ""}`,
    development === true ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    ["img-src 'self'", ...imageHosts.map((h) => `https://${h}`)].join(" "),
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    frames.length ? `frame-src ${frames.join(" ")}` : "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ];
  if (reportPath) directives.push(`report-uri ${reportPath}`);
  return directives.join("; ");
}
