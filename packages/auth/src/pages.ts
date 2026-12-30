/**
 * Enid Auth's own pages (plan Task 5.1): /_enid/sign-in, /_enid/sign-in/email,
 * /_enid/sign-in/host, /_enid/sign-in/enroll, and /_enid/account. Security-critical (rule 12):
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
  /** The service that hosts this site and signs its owner in (checked by enidAuth): offered first. */
  host?: { name: string; url: string };
}

/** The hosting service's address for coming back to `next`; `confirm` asks it for a passkey. */
const hostHref = (host: { url: string }, next: string, confirm: boolean): string =>
  `${host.url}?next=${encodeURIComponent(next)}${confirm ? "&confirm=1" : ""}`;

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
/** The new codes, shown once. Only enrollment has somewhere to go on to, so only it has the button. */
const codesBox = (goOn: boolean): Html =>
  html`<section id="codes-box" hidden>
    <h2>Save your recovery codes now</h2>
    <p>
      <strong>They will not be shown again.</strong> If you lose your passkey, one of these codes signs you in. Each works once. Keep them
      in your password manager, or print them.
    </p>
    <ul id="codes" class="codes"></ul>
    ${goOn ? html`<p><button type="button" id="codes-saved" class="primary">I saved them, go on</button></p>` : html``}
  </section>`;

/**
 * What to do without a passkey, the same words for everyone: it says how passkeys are made here,
 * never whether this visitor, or any address, has an account or one.
 */
const invitation = html`<p>
    <strong>Never made one?</strong> If you help run this site, you make your passkey from your invitation: the one-time link you were given
    when you were invited. Open that link on this device and follow it.
  </p>
  <p>
    <strong>No link, or it stopped working?</strong> A link works once, and only for a short time. Ask the person who set up this site, or
    who invited you, for a new one.
  </p>`;

/** Confirming takes a passkey and nothing else, so this page says where one comes from and how to get back in without it. */
function confirmIdentity(request: Request, next: string, o: PageOptions): Response {
  const otherWays = `/_enid/sign-in?next=${encodeURIComponent(next)}`;
  if (o.host)
    return layout(
      request,
      "sign-in",
      `Sign in to ${o.siteName}`,
      next,
      html`<h1>Confirm it is you</h1>
        <p class="lead">
          This change matters more than most, so ${o.host.name} asks for your fingerprint, face or PIN. Then you come straight back.
        </p>
        ${notice}
        <section>
          <p><a class="button primary" href="${hostHref(o.host, next, true)}">Confirm with ${o.host.name}</a></p>
        </section>
        <details>
          <summary>Did you make a passkey for ${o.siteName} itself?</summary>
          <p>You can use that one instead.</p>
          <p><button type="button" id="passkey">Sign in with a passkey</button></p>
        </details>`,
    );
  return layout(
    request,
    "sign-in",
    `Sign in to ${o.siteName}`,
    next,
    html`<h1>Confirm it is you</h1>
      <p class="lead">To go on, sign in to ${o.siteName} with your passkey. You may be asked for it even if you signed in earlier.</p>
      ${notice}
      <section>
        <p>Press the button, then unlock your device as you always do: with your face, fingerprint or PIN.</p>
        <p><button type="button" id="passkey" class="primary">Sign in with a passkey</button></p>
      </section>
      <section>
        <h2>No passkey?</h2>
        ${invitation}
        <p>
          <strong>Lost yours?</strong> <a href="${otherWays}">Sign in another way</a>, with ${o.email ? "a link by email or " : ""}a
          recovery code. Then add a new passkey.
        </p>
      </section>`,
  );
}

function signIn(request: Request, url: URL, o: PageOptions): Response {
  const next = safeNext(url.searchParams.get("next"));
  if (url.searchParams.get("step-up") === "1") return confirmIdentity(request, next, o);
  if (o.host)
    return layout(
      request,
      "sign-in",
      `Sign in to ${o.siteName}`,
      next,
      html`<h1>Sign in to ${o.siteName}</h1>
        <p class="lead">Is this your site? Sign in with ${o.host.name}, and you come straight back here.</p>
        ${notice}
        <section>
          <p><a class="button primary" href="${hostHref(o.host, next, false)}">Continue with ${o.host.name}</a></p>
        </section>
        <details>
          <summary>Other ways to sign in</summary>
          ${waysIn(o)}
        </details>`,
    );
  return layout(
    request,
    "sign-in",
    `Sign in to ${o.siteName}`,
    next,
    html`<h1>Sign in to ${o.siteName}</h1>
      ${notice} ${waysIn(o)}`,
  );
}

/** The ways in this site has of its own. */
function waysIn(o: PageOptions): Html {
  return html`<section>
      <h2>With your passkey</h2>
      <p>Unlock your device as you always do: with your face, fingerprint or PIN. A passkey on your phone or a security key works too.</p>
      <p><button type="button" id="passkey" class="primary">Sign in with a passkey</button></p>
    </section>
    ${
      o.email
        ? html`<section>
            <h2>Or get a link by email</h2>
            <form id="email-form">
              <label for="email">Email address</label>
              <input type="email" id="email" autocomplete="email" required maxlength="254" />
              <label class="check"
                ><input type="checkbox" id="lost" /><span
                  >I lost my passkey <span class="muted">(if you help run this site, the link starts to work after 24 hours)</span></span
                ></label
              >
              <p><button type="submit">Email me a link</button></p>
            </form>
          </section>`
        : html``
    }
    <section>
      <h2>Or use a recovery code</h2>
      <form id="code-form">
        <p>One of the codes you saved when you made your passkey. Each works once.</p>
        <label for="code">Recovery code</label>
        <input type="text" id="code" autocomplete="one-time-code" required maxlength="64" spellcheck="false" />
        <p><button type="submit">Sign in with the code</button></p>
      </form>
    </section>
    <section>
      <h2>No passkey?</h2>
      ${invitation}
    </section>`;
}

/** Where the hosting service sends the owner's browser: its script signs in and goes on. */
function hostLink(request: Request, url: URL, host: { name: string; url: string }, o: PageOptions): Response {
  const next = safeNext(url.searchParams.get("next"));
  return layout(
    request,
    "host",
    `Opening ${o.siteName}`,
    next,
    html`<h1>Opening ${o.siteName}</h1>
      <p class="lead">This takes a moment. The next page opens by itself.</p>
      ${notice}
      <p>Nothing happens? <a href="${hostHref(host, next, false)}">Open it again from ${host.name}</a>.</p>`,
  );
}

function emailLink(request: Request, url: URL, o: PageOptions): Response {
  return layout(
    request,
    "email",
    `Signing in to ${o.siteName}`,
    safeNext(url.searchParams.get("next")),
    html`<h1>Signing in to ${o.siteName}</h1>
      <p class="lead">This takes a moment. The next page opens by itself.</p>
      ${notice}
      <p>Nothing happens, or the link does not work? <a href="/_enid/sign-in">Sign in another way, or ask for a new link</a>.</p>`,
  );
}

function enroll(request: Request, o: PageOptions): Response {
  return layout(
    request,
    "enroll",
    `Join ${o.siteName}`,
    "/_enid/account",
    html`<h1>Make your passkey for ${o.siteName}</h1>
      <p class="lead">A passkey is how you sign in here. There is no password to remember.</p>
      ${notice}
      <section id="enroll-box">
        <p>Your device asks for your face, fingerprint or PIN, as when you unlock it. Then you get recovery codes to save.</p>
        <label for="display-name">Your name (optional)</label>
        <input type="text" id="display-name" maxlength="80" autocomplete="name" />
        <p><button type="button" id="enroll" class="primary">Make my passkey</button></p>
      </section>
      ${codesBox(true)}`,
  );
}

function account(request: Request, o: PageOptions): Response {
  return layout(
    request,
    "account",
    `Your account on ${o.siteName}`,
    "/_enid/account",
    html`<h1>Your account</h1>
      <p class="lead"><span id="who">How you sign in to ${o.siteName}</span>. <a href="/">Go to the site</a></p>
      ${notice}
      <section>
        <h2>Your passkeys</h2>
        ${o.host ? html`<p>You sign in with ${o.host.name}, so you do not need a passkey here. You can still make one, as another way in.</p>` : html``}
        <p>A passkey signs you in with your face, fingerprint or PIN. Add one on each phone or computer you use.</p>
        <ul id="passkeys" class="rows"></ul>
        <label for="passkey-label">Name for a new passkey (optional)</label>
        <input type="text" id="passkey-label" maxlength="80" />
        <p><button type="button" id="add-passkey" class="primary">Add a passkey</button></p>
      </section>
      <section>
        <h2>Recovery codes</h2>
        <p>If you lose your passkey, a recovery code signs you in. Each works once. Codes left: <strong id="codes-left">…</strong></p>
        <p>Making new codes stops all the old ones from working.</p>
        <p><button type="button" id="new-codes">Make new recovery codes</button></p>
      </section>
      ${codesBox(false)}
      <section>
        <h2>Where you are signed in</h2>
        <ul id="sessions" class="rows"></ul>
        <p><button type="button" id="sign-out">Sign out here</button></p>
        <p>See a device you do not know, or lost one? Sign out everywhere. It also disconnects the AI assistants you connected.</p>
        <p><button type="button" id="sign-out-all" class="danger">Sign out everywhere</button></p>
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
  if (p === "/_enid/sign-in/host" && o.host) return hostLink(request, url, o.host, o);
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
