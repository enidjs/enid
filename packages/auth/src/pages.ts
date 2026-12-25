/**
 * Enid Auth's own pages (plan Task 5.1): /_enid/sign-in, /_enid/sign-in/email,
 * /_enid/sign-in/enroll, and /_enid/account. Security-critical (rule 12):
 * - built only from html`` templates, whose interpolations are escaped unless already Html;
 * - no inline script: the one script is CLIENT_JS at /_enid/auth/client.js, and the CSP allows
 *   only it (script-src 'self'), no framing, no plugins, and connections to this site only;
 * - the few values a page shows (the site's name, a same-site "next" path) are text;
 * - no-store, no-referrer, and the per-session token cookie set if the browser has none, so the
 *   pages' posts pass the cross-site check even on a site without Enid's proxy.
 */
import { safeNext } from "@enidjs/identity";
import { CSRF_COOKIE, newCsrfToken, readCookie } from "@enidjs/server";
import { CLIENT_JS, STYLE_CSS } from "./client";

export class Html {
  constructor(readonly value: string) {}
  toString() {
    return this.value;
  }
}
const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (value: unknown): Html => new Html(String(value).replace(/[&<>"']/g, (c) => ESCAPES[c] as string));
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    out += (v instanceof Html ? v.value : esc(v).value) + (strings[i + 1] ?? "");
  });
  return new Html(out);
}

export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": PAGE_CSP,
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

export interface PageOptions {
  siteName: string;
  email: boolean;
}

function layout(request: Request, page: string, title: string, next: string, body: Html): Response {
  const doc = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${title}</title>
        <link rel="stylesheet" href="/_enid/auth/style.css" />
      </head>
      <body data-page="${page}" data-next="${next}">
        <main>${body}</main>
        <script src="/_enid/auth/client.js"></script>
      </body>
    </html>`;
  const headers = new Headers(HEADERS);
  if (!/^[A-Za-z0-9_-]{43}$/.test(readCookie(request, CSRF_COOKIE) ?? ""))
    headers.append("Set-Cookie", `${CSRF_COOKIE}=${newCsrfToken()}; Path=/; Secure; SameSite=Strict`);
  return new Response(doc.value, { status: 200, headers });
}

const notice = html`<p id="notice" class="notice" role="status" aria-live="polite"></p>`;
const codesBox = html`<section id="codes-box" hidden>
  <h2>Your recovery codes</h2>
  <p>Each works once, if you lose your passkey. Save them in your password manager now: they will not be shown again.</p>
  <ul id="codes" class="codes"></ul>
  <button type="button" id="codes-saved">I saved them</button>
</section>`;

function signIn(request: Request, url: URL, o: PageOptions): Response {
  const next = safeNext(url.searchParams.get("next"));
  const stepUp = url.searchParams.get("step-up") === "1";
  return layout(
    request,
    "sign-in",
    `Sign in to ${o.siteName}`,
    next,
    html`<h1>${stepUp ? "Confirm it is you" : `Sign in to ${o.siteName}`}</h1>
      ${notice}
      <section>
        <p>
          ${stepUp ? "This needs a recent sign-in. Use your passkey." : "Use the passkey on this device, your phone, or a security key."}
        </p>
        <button type="button" id="passkey">Sign in with a passkey</button>
      </section>
      ${
        o.email && !stepUp
          ? html`<section>
              <h2>Or get a link by email</h2>
              <form id="email-form">
                <label for="email">Email address</label>
                <input type="email" id="email" autocomplete="email" required maxlength="254" />
                <label><input type="checkbox" id="lost" /> I lost my passkey (staff: the link works after 24 hours)</label>
                <p><button type="submit">Email me a link</button></p>
              </form>
            </section>`
          : html``
      }
      ${
        stepUp
          ? html``
          : html`<section>
              <h2>Or use a recovery code</h2>
              <form id="code-form">
                <label for="code">Recovery code</label>
                <input type="text" id="code" autocomplete="one-time-code" required maxlength="64" spellcheck="false" />
                <p><button type="submit">Sign in with the code</button></p>
              </form>
            </section>`
      }`,
  );
}

function emailLink(request: Request, url: URL, o: PageOptions): Response {
  return layout(
    request,
    "email",
    `Signing in to ${o.siteName}`,
    safeNext(url.searchParams.get("next")),
    html`<h1>Signing in to ${o.siteName}</h1>
      ${notice}
      <p class="muted">If nothing happens, <a href="/_enid/sign-in">sign in another way</a>.</p>`,
  );
}

function enroll(request: Request, o: PageOptions): Response {
  return layout(
    request,
    "enroll",
    `Join ${o.siteName}`,
    "/_enid/account",
    html`<h1>Make your passkey for ${o.siteName}</h1>
      ${notice}
      <section id="enroll-box">
        <p>A passkey signs you in with this device's screen lock or a security key. No password.</p>
        <label for="display-name">Your name (optional)</label>
        <input type="text" id="display-name" maxlength="80" autocomplete="name" />
        <p><button type="button" id="enroll">Create a passkey</button></p>
      </section>
      ${codesBox}`,
  );
}

function account(request: Request, o: PageOptions): Response {
  return layout(
    request,
    "account",
    `Your account on ${o.siteName}`,
    "/_enid/account",
    html`<h1 id="who">Your account</h1>
      ${notice}
      <section>
        <h2>Passkeys</h2>
        <ul id="passkeys"></ul>
        <label for="passkey-label">Name for a new passkey (optional)</label>
        <input type="text" id="passkey-label" maxlength="80" />
        <p><button type="button" id="add-passkey">Add a passkey</button></p>
      </section>
      <section>
        <h2>Recovery codes</h2>
        <p><span id="codes-left">0</span> left. Making new codes replaces them all.</p>
        <button type="button" id="new-codes">Make new recovery codes</button>
      </section>
      ${codesBox}
      <section>
        <h2>Where you are signed in</h2>
        <ul id="sessions"></ul>
        <button type="button" id="sign-out">Sign out</button>
        <button type="button" id="sign-out-all">Sign out everywhere</button>
        <p>Signing out everywhere also disconnects the agents you connected.</p>
      </section>`,
  );
}

/** The pages and their two static files, or null for any other path. GET and HEAD only. */
export function pageFor(request: Request, o: PageOptions): Response | null {
  const url = new URL(request.url);
  const p = url.pathname;
  if (p === "/_enid/auth/client.js")
    return new Response(CLIENT_JS, {
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
    });
  if (p === "/_enid/auth/style.css")
    return new Response(STYLE_CSS, {
      headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
    });
  if (p === "/_enid/sign-in") return signIn(request, url, o);
  if (p === "/_enid/sign-in/email") return emailLink(request, url, o);
  if (p === "/_enid/sign-in/enroll") return enroll(request, o);
  if (p === "/_enid/account") return account(request, o);
  return null;
}

/** Whether a path is one of Enid Auth's (routes, pages, or their files). */
export const isAuthPath = (pathname: string): boolean =>
  pathname.startsWith("/_enid/auth/") ||
  pathname === "/_enid/sign-in" ||
  pathname.startsWith("/_enid/sign-in/") ||
  pathname === "/_enid/account";
