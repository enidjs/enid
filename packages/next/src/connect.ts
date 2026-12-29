/**
 * Connecting an agent (Track R1-3): the pages a person sees at /_enid/connect, and the addresses
 * their agent calls under it. The rules are the service's (@enidjs/server agent-sign-in.ts); this
 * file is the web around them. Security-critical: change only with tests.
 *
 * - The pages have no script and may not be framed. Their policy lets a form answer to this site
 *   and, on the page that asks, to the one address the person would be sent back to: a browser
 *   checks the redirect after a form's post too, so the proxy leaves these pages their own policy.
 * - An agent's name and addresses are text it chose: always escaped, and named as its claim. What
 *   the page states as fact is where the answer goes.
 * - Only a session acts here, never a token, and every form carries the page's token and this
 *   site's Origin (checkFormToken). What was asked is checked again when the person answers.
 * - The token, registration and revocation addresses take no cookies into account, so they need no
 *   cross-site check: what they accept is a secret only the agent has.
 */
import type { ActorRef, Capability } from "@enidjs/core";
import {
  ChangeSetError,
  checkFormToken,
  CONNECT_PATH,
  MAX_AUTHORIZE_URL,
  TokenError,
  windowLimiter,
  type AgentSignIn,
  type SignInRequest,
} from "@enidjs/server";
import { APPROVALS_HEADERS, html, Html } from "./approvals";

/** What each permission lets an agent do, in a person's words. */
const SAYS: Readonly<Record<string, string>> = {
  "graph.read": "See every page, draft and past version of this site",
  "pages.write": "Suggest changes to pages, their text, pictures and design",
  "data.write": "Suggest changes to forms, calculators and collections",
  "logic.write": "Suggest changes to rules and actions",
  "components.write": "Suggest new building blocks for pages",
  "analytics.read": "See the site's checks, reports and spending",
  "data.read": "See the site's records, with personal details hidden",
};
const ORDER = Object.keys(SAYS) as Capability[];

const STYLE = `*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:26px;line-height:1.25;margin:0 0 12px;overflow-wrap:anywhere}
h2{font-size:19px;line-height:1.3;margin:0 0 8px;overflow-wrap:anywhere}h2.part{margin:28px 0 12px}p{margin:0 0 12px;overflow-wrap:anywhere}a{color:#0b57d0}.note{color:#555;font-size:14px}
.box{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:0 0 16px}.box>:last-child{margin-bottom:0}.box>label+p{margin-top:8px}
.warn{background:#fff4e5;border-left:4px solid #e65100;padding:12px 16px;margin:0 0 16px}
label{display:flex;gap:10px;min-height:44px;padding:9px 0;cursor:pointer}label input{flex:none;width:20px;height:20px;margin:2px 0 0}
button{font:inherit;min-height:44px;padding:8px 18px;border-radius:8px;border:1px solid #767676;background:#fff;color:#1a1a1a;cursor:pointer;margin:0 8px 8px 0}
button.go{background:#0b57d0;border-color:#0b57d0;color:#fff;font-weight:600}button.end{border-color:#b3261e;color:#b3261e;margin:0}
:focus-visible{outline:3px solid #f9a825;outline-offset:2px}
code{display:block;font:16px/1.5 ui-monospace,monospace;background:#fafafa;border:1px solid #ddd;border-radius:8px;padding:9px 12px;margin:4px 0 0;overflow-wrap:anywhere;user-select:all}
ul{list-style:none;margin:0;padding:0}.may{list-style:disc;margin:0 0 12px;padding-left:22px}ol{margin:0;padding-left:22px}ol li{margin:0 0 12px}`;

const none = new Html("");
const page = (title: string, body: Html): string =>
  html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${title}</title>
        <style>
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <main>
          <h1>${title}</h1>
          ${body}
        </main>
      </body>
    </html>`.value;

/** Where the person is sent back to, as they would recognize it. */
const backTo = (uri: string): string => {
  const u = new URL(uri);
  return u.protocol === "http:" ? "an app on this computer" : u.host;
};
/** The one more place this page's form may lead, for its policy (CSP has no way to name an IPv6 address). */
const formTarget = (uri: string): string => {
  const u = new URL(uri);
  return u.hostname.startsWith("[") ? "http:" : u.origin;
};

export interface ConnectDeps {
  projectId: string;
  signIn: AgentSignIn | undefined;
  /** The signed-in person, or the response that sends them to sign in and back to this request. */
  person: (request: Request) => Promise<{ by: ActorRef; who: string } | { response: Response }>;
  formToken: (request: Request) => { token: string; setCookie?: string };
  readCapped: (request: Request, max: number) => Promise<Uint8Array | null>;
  addressOf: (request: Request) => string;
  allowedOrigins: readonly string[];
}

export function connectRoutes(deps: ConnectDeps) {
  const perAddress = windowLimiter({ limit: 60 });
  const registrations = windowLimiter({ limit: 20 });
  /** Each may read an agent's document from the network. */
  const asks = windowLimiter({ limit: 30 });

  const oauth = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...headers } });
  const slowDown = (retryAfter: number) =>
    oauth(
      429,
      { error: "temporarily_unavailable", error_description: `Try again in ${retryAfter} seconds.` },
      { "Retry-After": String(retryAfter) },
    );
  const missing = () => oauth(404, { error: "This site does not take connections from agents." });

  function show(request: Request, status: number, title: string, body: (token: string) => Html, target?: string): Response {
    const { token, setCookie } = deps.formToken(request);
    const policy = `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${target ? ` ${target}` : ""}; frame-ancestors 'none'; base-uri 'none'`;
    return new Response(page(title, body(token)), {
      status,
      headers: { ...APPROVALS_HEADERS, "Content-Security-Policy": policy, ...(setCookie ? { "Set-Cookie": setCookie } : {}) },
    });
  }
  const problem = (request: Request, status: number, text: string) =>
    show(
      request,
      status,
      "This assistant cannot be connected",
      () =>
        html`<div class="box"><p>${text}</p></div>
          <p>Nothing was allowed, and nothing on your site has changed.</p>
          <p class="note">If you try again and still see this page, show it to whoever set up the assistant.</p>`,
    );
  const seeOther = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });

  /** The page that asks: who, back to where, and what it may do. */
  async function ask(request: Request, signIn: AgentSignIn, who: { by: ActorRef; who: string }, r: SignInRequest, query: string) {
    const may = await signIn.grantable(deps.projectId, who.by);
    if (!may.includes("graph.read"))
      return problem(
        request,
        403,
        `You are signed in as ${who.who}, who may not let an assistant see this site. Sign in as someone who may.`,
      );
    const { client } = r;
    const to = backTo(r.redirectUri);
    const site = new URL(signIn.issuer).host;
    const option = (c: Capability) =>
      html`<label
        ><input type="checkbox" name="scope" value="${c}" ${r.scopes.includes(c) ? new Html("checked") : none} />${SAYS[c] ?? c}</label
      >`;
    const offered = ORDER.filter((c) => c !== "graph.read" && may.includes(c));
    const asked = offered.some((c) => r.scopes.includes(c));
    return show(
      request,
      200,
      `Let ${client.name} work on ${site}?`,
      (token) =>
        html`<p>An AI assistant, or another app, asks to connect to your site.</p>
          <div class="warn"><strong>Go on only if you just started this yourself.</strong> If you did not, press “Don't allow”.</div>
          <div class="box">
            <h2>Who is asking</h2>
            <p>
              “${client.name}” is the name it gave itself; nobody has checked it.
              ${client.host ? html`What it says about itself is published at <strong>${client.host}</strong>.` : none}
            </p>
            <h2>Where you go next</h2>
            <p>Your answer goes to <strong>${to}</strong>, and so do you. If that is not what you expect, do not allow it.</p>
          </div>
          <form method="post" action="${CONNECT_PATH}/authorize">
            <input type="hidden" name="csrf" value="${token}" /><input type="hidden" name="request" value="${query}" />
            <div class="box">
              <h2>What it will be able to do</h2>
              <p>
                It will be able to see every page, draft and past version of this
                site.${offered.length ? ` You choose the rest${asked ? "; what it asked for is ticked" : ""}:` : ""}
              </p>
              ${offered.map(option)}
              <p>What your forms mark as personal stays hidden from it.</p>
            </div>
            <p><strong>It cannot put anything live.</strong> Every change it suggests waits until a person here approves it.</p>
            <button class="go" type="submit" name="answer" value="allow">Allow</button>
            <button type="submit" name="answer" value="deny">Don't allow</button>
          </form>
          <p class="note">
            You are signed in as ${who.who}. You can disconnect it at any time on <a href="${CONNECT_PATH}">Connected AI assistants</a>.
          </p>`,
      formTarget(r.redirectUri),
    );
  }

  async function authorize(request: Request, signIn: AgentSignIn, url: URL): Promise<Response> {
    if (url.pathname.length + url.search.length > MAX_AUTHORIZE_URL)
      return problem(request, 400, "The assistant's request is too long for this site to read. Start again from the assistant.");
    // Before anything is read: only a signed-in person makes this site look at an agent's address.
    const who = await deps.person(request);
    if ("response" in who) return who.response;
    const admitted = asks.hit(who.by.id);
    if (!admitted.ok) return problem(request, 429, `Too many requests to connect. Try again in ${admitted.retryAfter} seconds.`);
    const checked = await signIn.check(deps.projectId, url.searchParams);
    if (!checked.ok) return problem(request, 400, checked.problem);
    return ask(request, signIn, who, checked.request, url.search.slice(1));
  }

  /** A form of these pages, checked: its fields, or the page that says what was wrong. */
  async function form(request: Request, keys: readonly string[], repeated?: string): Promise<URLSearchParams | Response> {
    const raw = await deps.readCapped(request, 16_384);
    if (!raw) return problem(request, 413, "That form is too large.");
    const f = new URLSearchParams(new TextDecoder().decode(raw));
    const checked = checkFormToken(request, f.get("csrf"), { allowedOrigins: deps.allowedOrigins });
    if (!checked.ok)
      return problem(request, 403, "This page was open too long, or the answer did not come from it. Start again from the assistant.");
    const names = [...f.keys()].filter((k) => k !== repeated);
    if (names.some((k) => k !== "csrf" && !keys.includes(k)) || new Set(names).size !== names.length || keys.some((k) => !f.has(k)))
      return problem(request, 400, "That form was not this page's. Start again from the assistant.");
    return f;
  }

  async function answer(request: Request, signIn: AgentSignIn): Promise<Response> {
    const f = await form(request, ["request", "answer"], "scope");
    if (f instanceof Response) return f;
    const query = f.get("request") ?? "";
    // Signing in again comes back to the page that asks, never past it.
    const asked = new Request(new URL(`${CONNECT_PATH}/authorize?${query}`, request.url), { headers: request.headers });
    const who = await deps.person(asked);
    if ("response" in who) return who.response;
    const admitted = asks.hit(who.by.id);
    if (!admitted.ok) return problem(request, 429, `Too many requests to connect. Try again in ${admitted.retryAfter} seconds.`);
    const checked = await signIn.check(deps.projectId, new URLSearchParams(query));
    if (!checked.ok) return problem(request, 400, checked.problem);
    if (f.get("answer") === "deny") return seeOther(signIn.decline(checked.request).redirect);
    if (f.get("answer") !== "allow") return problem(request, 400, "Choose Allow or Don't allow.");
    try {
      return seeOther((await signIn.allow(deps.projectId, who.by, checked.request, f.getAll("scope"))).redirect);
    } catch (e) {
      if (e instanceof ChangeSetError || e instanceof TokenError) return problem(request, 403, e.message);
      throw e;
    }
  }

  const day = (iso: string) =>
    html`<time datetime="${iso}"
      >${new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}</time
    >`;
  /** Connected AI assistants: the address to give one, and those connected now. */
  async function agents(request: Request, signIn: AgentSignIn, ended: boolean): Promise<Response> {
    const who = await deps.person(request);
    if ("response" in who) return who.response;
    let list;
    try {
      list = await signIn.connections(deps.projectId, who.by);
    } catch (e) {
      if (e instanceof ChangeSetError) return problem(request, 403, e.message);
      throw e;
    }
    return show(
      request,
      200,
      "Connected AI assistants",
      (token) =>
        html`${ended ? html`<p role="status"><strong>Disconnected. It can no longer see this site.</strong></p>` : none}
          <p>
            An AI assistant you connect can look at this site and suggest changes. Nothing it suggests goes live until a person here
            approves it.
          </p>
          <h2 class="part">Connected now</h2>
          ${
            list.connections.length === 0
              ? html`<p>No AI assistant is connected. When you connect one, you see here what it may do, and you can disconnect it.</p>`
              : none
          }
          <ul>
            ${list.connections.map(
              (c) =>
                html`<li class="box">
                  <h2 id="c-${c.id}">${c.name}</h2>
                  <p class="note">
                    Connected on ${day(c.createdAt)}${list.everyone ? ` by ${c.person.id}` : ""}. Ends by itself on ${day(c.expiresAt)}, or
                    sooner if it is not used.
                  </p>
                  <p>It can:</p>
                  <ul class="may">
                    ${ORDER.filter((s) => c.scopes.includes(s)).map((s) => html`<li>${SAYS[s] ?? s}</li>`)}
                  </ul>
                  <form method="post" action="${CONNECT_PATH}">
                    <input type="hidden" name="csrf" value="${token}" />
                    <button class="end" type="submit" name="disconnect" value="${c.id}" aria-describedby="c-${c.id}">Disconnect</button>
                  </form>
                </li>`,
            )}
          </ul>
          <h2 class="part">Connect an AI assistant</h2>
          <div class="box">
            <ol>
              <li>Copy your site's address for assistants: <code>${signIn.resource}</code></li>
              <li>In your assistant, add a new connection (it may say “connector” or “MCP server”) and paste the address there.</li>
              <li>It brings you back here. You choose what it may do, and press Allow.</li>
            </ol>
          </div>
          <p><a href="/_enid/approvals">See the changes that wait for your approval</a></p>`,
    );
  }

  async function disconnect(request: Request, signIn: AgentSignIn): Promise<Response> {
    const f = await form(request, ["disconnect"]);
    if (f instanceof Response) return f;
    const who = await deps.person(new Request(new URL(CONNECT_PATH, request.url), { headers: request.headers }));
    if ("response" in who) return who.response;
    try {
      await signIn.disconnect(deps.projectId, f.get("disconnect") ?? "", who.by);
    } catch (e) {
      if (e instanceof ChangeSetError || e instanceof TokenError) return problem(request, 403, e.message);
      throw e;
    }
    return seeOther(`${CONNECT_PATH}?ended=1`);
  }

  /** What an agent posts to the token and revocation addresses: a form, as OAuth has it. */
  async function posted(request: Request): Promise<URLSearchParams | Response> {
    const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded")
      return oauth(400, { error: "invalid_request", error_description: "Send application/x-www-form-urlencoded." });
    const raw = await deps.readCapped(request, 16_384);
    if (!raw) return oauth(413, { error: "invalid_request", error_description: "Send at most 16 KB." });
    return new URLSearchParams(new TextDecoder().decode(raw));
  }

  /** Whether agents may sign in here now. */
  const service = async (): Promise<AgentSignIn | null> => (deps.signIn && (await deps.signIn.available()) ? deps.signIn : null);

  return {
    service,

    /** GET /_enid/connect, /_enid/connect/authorize and /_enid/connect/metadata. */
    async get(request: Request, path: string, url: URL): Promise<Response> {
      const signIn = await service();
      if (!signIn) return missing();
      if (path === "") return agents(request, signIn, url.searchParams.get("ended") === "1");
      if (path === "authorize") return authorize(request, signIn, url);
      if (path === "metadata") return oauth(200, signIn.metadata());
      return oauth(404, { error: "There is nothing here. The connected AI assistants are at /_enid/connect." });
    },

    /** POST /_enid/connect, and to authorize (a person's answer), token, register and revoke (the agent). */
    async post(request: Request, path: string): Promise<Response> {
      const signIn = await service();
      if (!signIn) return missing();
      if (path === "") return disconnect(request, signIn);
      if (path === "authorize") return answer(request, signIn);
      const admitted = (path === "register" ? registrations : perAddress).hit(deps.addressOf(request));
      if (!admitted.ok) return slowDown(admitted.retryAfter);
      if (path === "register") {
        const raw = await deps.readCapped(request, 16_384);
        let body: unknown = null;
        try {
          body = raw && JSON.parse(new TextDecoder().decode(raw));
        } catch {
          /* refused by its schema */
        }
        const out = signIn.register(body);
        return oauth(out.status, out.body);
      }
      if (path === "token") {
        const p = await posted(request);
        if (p instanceof Response) return p;
        const out = await signIn.token(deps.projectId, p);
        return oauth(out.status, out.body);
      }
      if (path === "revoke") {
        const p = await posted(request);
        if (p instanceof Response) return p;
        await signIn.revoke(deps.projectId, p);
        return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
      }
      return oauth(404, { error: "There is nothing here." });
    },
  };
}
