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
  owner: "Can do everything: change the site, approve changes and put them live.",
  admin: "Can do everything an owner can, except what only an owner decides.",
  editor: "Can change the site and put small changes live. Changes that remove things wait for an owner.",
  viewer: "Can look at everything and change nothing.",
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
  return { href: devSignInHref(url.pathname + url.search), label: "Choose who to be on this test site" };
}

const STYLE = `*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:26px;line-height:1.25;margin:0 0 12px;overflow-wrap:anywhere}
h2{font-size:19px;line-height:1.3;margin:0 0 8px}p{margin:0 0 12px;overflow-wrap:anywhere}a{color:#0b57d0}
.box{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:0 0 16px}.box>:last-child{margin-bottom:0}
.warn{background:#fff4e5;border-left:4px solid #e65100;padding:12px 16px;margin:0 0 16px}
ul{list-style:none;margin:0 0 16px;padding:0}li{margin:0 0 12px}.go{display:flex;flex-wrap:wrap;gap:0 24px;margin:0 0 4px}.go li{margin:0}.go a{display:inline-flex;align-items:center;min-height:44px}
button{font:inherit;min-height:44px;padding:8px 18px;border:1px solid #767676;border-radius:8px;background:#fff;color:#1a1a1a;cursor:pointer}
button[name=user]{display:block;width:100%;padding:12px 18px;text-align:left}button strong,button span{display:block}button strong::first-letter{text-transform:uppercase}button span{color:#555;font-size:14px}
button.main{background:#0b57d0;border-color:#0b57d0;color:#fff}button.main span{color:#fff}:focus-visible{outline:3px solid #f9a825;outline-offset:2px}
summary{min-height:44px;padding:10px 0;cursor:pointer}`;

const TITLE = "Who do you want to be on this test site?";

/** The page: the users as buttons, who is signed in now, and where to go. */
export function renderDevSignIn(model: {
  users: readonly DevSignInUser[];
  current: string | null;
  csrf: string;
  next: string | null;
  notice?: string;
}): string {
  const none = new Html("");
  // The owner first, as the main choice: most of what there is to see needs one.
  const ordered = model.users.filter((u) => u.id !== model.current).sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner"));
  const users = ordered.map(
    (u, i) =>
      html`<li>
        <button type="submit" name="user" value="${u.id}" ${i === 0 && !model.current ? new Html('class="main"') : none}>
          <strong>${u.id}</strong>
          <span>${ROLE_SAYS[u.role]}</span>
        </button>
      </li>`,
  );
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${TITLE}</title>
        <style>
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <main>
          <h1>${TITLE}</h1>
          ${model.notice ? html`<p class="warn" role="status"><strong>${model.notice}</strong></p>` : none}
          ${
            model.current
              ? html`<div class="box">
                    <p><strong>Signed in as ${model.current}.</strong> Where do you want to go?</p>
                    <ul class="go">
                      ${model.next ? html`<li><a href="${model.next}">The page you came from</a></li>` : none}
                      <li><a href="/_enid/edit">Edit the site</a></li>
                      <li><a href="/_enid/approvals">Changes to approve</a></li>
                      <li><a href="/">See the site</a></li>
                    </ul>
                    <form method="post" action="${DEV_SIGN_IN_PATH}">
                      <input type="hidden" name="csrf" value="${model.csrf}" />
                      <button type="submit" name="signout" value="1">Sign out</button>
                    </form>
                  </div>
                  <h2>Or be someone else</h2>`
              : html`<p>
                  Not signed in yet. Choose one: there is no password. ${model.next ? "Then you go back to the page you came from." : ""}
                </p>`
          }
          <form method="post" action="${DEV_SIGN_IN_PATH}">
            <input type="hidden" name="csrf" value="${model.csrf}" />
            ${model.next ? html`<input type="hidden" name="next" value="${model.next}" />` : none}
            <ul>
              ${users}
            </ul>
          </form>
          <p class="warn">
            <strong>For testing only.</strong> Anyone who can open this page can become the owner, so do not run the test site where others
            can reach it.
          </p>
          <details>
            <summary>Technical details</summary>
            <p>
              This page exists only in development mode (ENID_DEV=1). It answers on this machine's own addresses, and on any that
              ${DEV_HOSTS_ENV} names.
            </p>
          </details>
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
          <title>Open this test site on its own computer</title>
          <style>
            ${new Html(STYLE)}
          </style>
        </head>
        <body>
          <main>
            <h1>Open this test site on its own computer</h1>
            <p>You can sign in to a test site only on the computer it runs on. There, its address starts with http://localhost.</p>
            <details>
              <summary>Technical details</summary>
              <p>
                To sign in at another address, start the site with ${DEV_HOSTS_ENV} set to that host name, e.g.
                ${DEV_HOSTS_ENV}=192.168.1.20.
                <strong>Anyone who can reach the site there can then sign in as its owner.</strong>
              </p>
            </details>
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
      const raw = await deps.readCapped(request, 8192);
      if (!raw) return show(request, users, null, 413, "That form is too large, so nothing has changed. Choose again below.");
      const form = new URLSearchParams(new TextDecoder().decode(raw));
      const checked = checkFormToken(request, form.get("csrf"), { allowedOrigins: deps.allowedOrigins });
      if (!checked.ok)
        return show(
          request,
          users,
          null,
          403,
          checked.reason === "csrf_token"
            ? "This page was open too long, so nothing has changed. Choose again below."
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
