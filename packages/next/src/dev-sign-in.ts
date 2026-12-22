/**
 * Development sign-in (GET and POST /_enid/dev-sign-in): a page listing devAuth's users (owner,
 * editor, viewer), each a button that sets the enid_dev_user cookie devAuth reads. It replaces
 * setting that cookie by hand in the browser's console.
 *
 * Security (auth; review with a person):
 * - It exists only in development. createEnidApp turns it on only when its own devAuth is the
 *   sign-in and development mode is on (ENID_DEV=1, never NODE_ENV=production), and every request
 *   checks development mode again: anywhere else both methods answer 404, as for no route at all.
 * - It answers only a request addressed to this machine, or to a host ENID_DEV_HOSTS names
 *   (devHostAllowed, which devAuth asks too, so the cookie counts nowhere else).
 * - The page has no script: the response's Content-Security-Policy is the approvals page's
 *   (default-src 'none', form-action 'self', no framing, no caching).
 * - The buttons are plain form posts carrying the per-session form token in a hidden field, checked
 *   against the __Host-enid-approvals cookie and this site's Origin (checkFormToken), so another
 *   site cannot sign a visitor's browser in as someone (login CSRF). The fields are strict.
 * - Only a listed user may be chosen. Where to go next is a same-site path only, never an address
 *   elsewhere (no open redirect).
 * - Every value on the page is escaped (html`` and esc() from the approvals page).
 */
import { checkFormToken, DEV_HOSTS_ENV, DEV_USER_COOKIE, devHostAllowed, devModeOn, readCookie } from "@enidjs/server";
import { APPROVALS_HEADERS, html, Html } from "./approvals";

export const DEV_SIGN_IN_PATH = "/_enid/dev-sign-in";

export interface DevSignInUser {
  id: string;
  role: "owner" | "admin" | "editor" | "viewer";
}

/** What each role may do, in a sentence, for the page. */
const ROLE_SAYS: Readonly<Record<DevSignInUser["role"], string>> = {
  owner: "Everything, including publishing and destructive changes.",
  admin: "Everything an owner may, except what only an owner decides.",
  editor: "Edits content and publishes small changes; destructive ones wait for an owner.",
  viewer: "Reads only.",
};

/**
 * A same-site path to go to after signing in, or null. Only a path on this site: it must start with
 * one "/", hold no backslash or control character, and resolve to this origin.
 */
export function safeNext(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 2048) return null;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const here = "http://here.invalid";
  let u: URL;
  try {
    u = new URL(raw, here);
  } catch {
    return null;
  }
  return u.origin === here ? u.pathname + u.search : null;
}

/** The sign-in page's address, coming back to `next` (a same-site path) after. */
export function devSignInHref(next?: string | null): string {
  const to = safeNext(next);
  return to && to !== DEV_SIGN_IN_PATH ? `${DEV_SIGN_IN_PATH}?next=${encodeURIComponent(to)}` : DEV_SIGN_IN_PATH;
}

/** A sign-in screen's link to the page, coming back to this request's path after. */
export function devSignInLink(request: Request): { href: string; label: string } {
  const url = new URL(request.url);
  return { href: devSignInHref(url.pathname + url.search), label: "Sign in for development" };
}

const STYLE = `
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #f6f6f4; color: #1d1d1b; }
  main { max-width: 36rem; margin: 3rem auto; padding: 0 1.25rem; }
  h1 { font-size: 1.5rem; margin: 0 0 .5rem; }
  .note { color: #5b5b57; font-size: .9rem; }
  .who { margin: 1.25rem 0; }
  ul { list-style: none; padding: 0; margin: 1rem 0; }
  li { margin: .5rem 0; }
  button { font: inherit; cursor: pointer; border: 1px solid #c9c9c3; background: #fff; border-radius: .5rem; padding: .75rem 1rem; width: 100%; text-align: left; }
  button:hover, button.current { border-color: #1d1d1b; }
  button strong { display: block; }
  button span { color: #5b5b57; font-size: .9rem; }
  .out button { width: auto; padding: .4rem .8rem; }
  nav a { margin-right: 1rem; }
`;

/** The page: the users as buttons, who is signed in now, and where to go. */
export function renderDevSignIn(model: {
  users: readonly DevSignInUser[];
  current: string | null;
  csrf: string;
  next: string | null;
  notice?: string;
}): string {
  const none = new Html("");
  const users = model.users.map((u) => {
    const current = u.id === model.current;
    return html`<li>
      <button type="submit" name="user" value="${u.id}" ${current ? new Html('class="current"') : none}>
        <strong>${u.id}${current ? " (signed in)" : ""}</strong>
        <span>${ROLE_SAYS[u.role]}</span>
      </button>
    </li>`;
  });
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>Sign in for development</title>
        <style>
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <main>
          <h1>Sign in for development</h1>
          <p class="note">
            This page exists only in development (ENID_DEV=1), on this machine's own addresses and any that ENID_DEV_HOSTS names. Anyone who
            can reach it can sign in as the owner, so never run development mode where others can reach it.
          </p>
          ${model.notice ? html`<p role="status"><strong>${model.notice}</strong></p>` : none}
          <form method="post" action="${DEV_SIGN_IN_PATH}">
            <input type="hidden" name="csrf" value="${model.csrf}" />
            ${model.next ? html`<input type="hidden" name="next" value="${model.next}" />` : none}
            <ul>
              ${users}
            </ul>
          </form>
          ${
            model.current
              ? html`<form class="out" method="post" action="${DEV_SIGN_IN_PATH}">
                  <input type="hidden" name="csrf" value="${model.csrf}" />
                  <p class="who">Signed in as ${model.current}. <button type="submit" name="signout" value="1">Sign out</button></p>
                </form>`
              : html`<p class="who">Not signed in.</p>`
          }
          <nav>
            ${model.next ? html`<a href="${model.next}">Back to ${model.next}</a>` : none}
            <a href="/_enid/edit">Site editor</a>
            <a href="/_enid/approvals">Approvals</a>
            <a href="/">The site</a>
          </nav>
        </main>
      </body>
    </html>`.value;
}

export interface DevSignInDeps {
  /** devAuth's users, in the order shown. Undefined or empty: the page is off (404). */
  users: readonly DevSignInUser[] | undefined;
  /** The page's form token and the cookie that carries it (shared with the approvals page). */
  formToken: (request: Request) => { token: string; setCookie?: string };
  readCapped: (request: Request, max: number) => Promise<Uint8Array | null>;
  allowedOrigins: readonly string[];
  /** Whether development mode is on now. Default: devModeOn() on the process's environment. */
  devMode?: () => boolean;
}

const notHere = () =>
  new Response(JSON.stringify({ error: "No Enid handler here. Development sign-in exists only in development (ENID_DEV=1)." }), {
    status: 404,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const otherAddress = () =>
  new Response(
    html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width,initial-scale=1" />
          <title>Sign in for development</title>
          <style>
            ${new Html(STYLE)}
          </style>
        </head>
        <body>
          <main>
            <h1>Sign in for development</h1>
            <p>Development sign-in answers only on this machine. Open the site at its localhost address and sign in there.</p>
            <p>
              To sign in at another address, start the site with ${DEV_HOSTS_ENV} set to that host name, e.g. ${DEV_HOSTS_ENV}=192.168.1.20.
              Anyone who can reach the site there can then sign in as its owner.
            </p>
          </main>
        </body>
      </html>`.value,
    { status: 403, headers: APPROVALS_HEADERS },
  );

/** The cookie that signs a browser in as a dev user: HttpOnly, and sent on top-level navigations (Lax). */
const userCookie = (id: string) => `${DEV_USER_COOKIE}=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Lax`;
const signedOutCookie = `${DEV_USER_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
const seeOther = (location: string, setCookie: string) =>
  new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", "Set-Cookie": setCookie } });

export function devSignInRoutes(deps: DevSignInDeps) {
  const devMode = deps.devMode ?? (() => devModeOn());
  /** The users, when the page is on: listed by createEnidApp, and development mode on now. */
  const usersNow = (): readonly DevSignInUser[] | null => (deps.users && deps.users.length > 0 && devMode() ? deps.users : null);
  const currentUser = (request: Request, users: readonly DevSignInUser[]): string | null => {
    const id = readCookie(request, DEV_USER_COOKIE);
    return id && users.some((u) => u.id === id) ? id : null;
  };

  function show(request: Request, users: readonly DevSignInUser[], next: string | null, status = 200, notice?: string): Response {
    const { token, setCookie } = deps.formToken(request);
    const body = renderDevSignIn({ users, current: currentUser(request, users), csrf: token, next, ...(notice ? { notice } : {}) });
    return new Response(body, { status, headers: { ...APPROVALS_HEADERS, ...(setCookie ? { "Set-Cookie": setCookie } : {}) } });
  }

  return {
    /** Whether the page is on now (for the links on the sign-in screens). */
    on: (): boolean => usersNow() !== null,

    /** GET /_enid/dev-sign-in[?next=/path]: the page. */
    get(request: Request, url: URL): Response {
      const users = usersNow();
      if (!users) return notHere();
      if (!devHostAllowed(request)) return otherAddress();
      const next = safeNext(url.searchParams.get("next"));
      return show(request, users, next === DEV_SIGN_IN_PATH ? null : next);
    },

    /** POST /_enid/dev-sign-in with (csrf, user, next?) or (csrf, signout=1): sets or clears the cookie. */
    async post(request: Request): Promise<Response> {
      const users = usersNow();
      if (!users) return notHere();
      if (!devHostAllowed(request)) return otherAddress();
      const raw = await deps.readCapped(request, 4096);
      if (!raw) return show(request, users, null, 413, "That form is too large. Use the buttons on this page.");
      const form = new URLSearchParams(new TextDecoder().decode(raw));
      const checked = checkFormToken(request, form.get("csrf"), { allowedOrigins: deps.allowedOrigins });
      if (!checked.ok)
        return show(
          request,
          users,
          null,
          403,
          checked.reason === "csrf_token"
            ? "This form's session token did not match. Use the buttons on this page again."
            : `${checked.message.split(". ")[0]}. Use the buttons on this page.`,
        );
      // Strict: each form sends exactly its fields, once (rule 6).
      const keys = [...form.keys()];
      const signingOut = form.has("signout");
      const allowed = signingOut ? ["csrf", "signout"] : ["csrf", "user", "next"];
      if (keys.some((k) => !allowed.includes(k)) || new Set(keys).size !== keys.length || (signingOut && form.get("signout") !== "1"))
        return show(request, users, null, 400, `This form sends ${allowed.join(", ")} and nothing else. Use the buttons on this page.`);
      if (signingOut) return seeOther(DEV_SIGN_IN_PATH, signedOutCookie);
      const user = users.find((u) => u.id === form.get("user"));
      if (!user)
        return show(request, users, null, 400, `Choose one of ${users.map((u) => u.id).join(", ")} with the buttons on this page.`);
      const given = form.get("next");
      const next = given ? safeNext(given) : null;
      if (given && !next) return show(request, users, null, 400, "Where to go next must be a path on this site, such as /_enid/edit.");
      return seeOther(next ?? DEV_SIGN_IN_PATH, userCookie(user.id));
    },
  };
}
