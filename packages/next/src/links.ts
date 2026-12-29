/**
 * Connections with other sites in a Next app (BUILD_PLAN M4-9; SPEC §11.4): where they are kept,
 * and their routes. The rules are in @enidjs/server links.ts.
 *
 * - POST /_enid/links/offer | request | approved | ended | actions/<id>: signed messages from other
 *   sites. No cookie or token counts there, only the signature.
 * - GET /_enid/api/links, POST /_enid/api/links {"site", "use", "offer", "days"?}, and POST
 *   /_enid/api/links/look | approve | end | tell: for a signed-in caller, decided as links.manage.
 * - /_enid/connected-sites: the same for the owner, in plain words (connected-sites-page.ts). Its
 *   forms carry the page's token, and act only for a signed-in person.
 * - POST /_enid/connected-sites/share | pass: the owner's switches (sharing.ts). Each is a change set,
 *   proposed, approved, and published as the person who pressed it, and decided as any other.
 */
import type { ActorRef, ExchangeStore, SiteLinkStore } from "@enidjs/core";
import {
  ChangeSetError,
  LinkError,
  MAX_LINK_BODY,
  PolicyDeniedError,
  linkService,
  memoryExchanges,
  memorySiteLinks,
  peerKeys,
  signedRequests,
  type ActionRunner,
  type ChangeSetService,
  type Environment,
  type LinkService,
  type LinkServiceDeps,
  type Sharing,
  type Turn,
  windowLimiter,
} from "@enidjs/server";
import { approveAndPublish } from "./approvals-publish";
import { renderConnectedSites, renderOffer, type ConnectedSitesNotice } from "./connected-sites-page";

export interface AppLinksDeps extends Omit<LinkServiceDeps, "store" | "exchanges" | "door"> {
  /** The app's storage, opened when first needed. */
  storage: () => Promise<object>;
  production: boolean;
}

type Kept = SiteLinkStore & ExchangeStore;
const shared = globalThis as { __enidSiteLinks?: WeakMap<object, Kept> };

/** The connection service of an app: its connections in the app's storage, or in memory in development. */
export function appLinks(deps: AppLinksDeps): { service: LinkService; store: SiteLinkStore } {
  const { storage, production, ...rest } = deps;
  const open = async (): Promise<Kept> => {
    const s = await storage();
    if (typeof (s as Partial<Kept>).askForLink === "function" && typeof (s as Partial<Kept>).recordExchange === "function")
      return s as Kept;
    if (production) throw new LinkError("This storage keeps no connections. Use the Postgres adapter (postgresAdapter).", 503);
    // Development: one store per storage in this process, shared by every route bundle's app.
    const all = (shared.__enidSiteLinks ??= new WeakMap());
    let mem = all.get(s);
    if (!mem) all.set(s, (mem = { ...memorySiteLinks(), ...memoryExchanges(deps.now) }));
    return mem;
  };
  const store: Kept = {
    siteLinks: async (p, at) => (await open()).siteLinks(p, at),
    siteLink: async (p, peer) => (await open()).siteLink(p, peer),
    askForLink: async (p, link, by, at) => (await open()).askForLink(p, link, by, at),
    activateLink: async (p, link, by, at) => (await open()).activateLink(p, link, by, at),
    endLink: async (p, link, by, at) => (await open()).endLink(p, link, by, at),
    toldLink: async (p, link, at) => (await open()).toldLink(p, link, at),
    sameOrganizationKey: async (p, keyId) => (await open()).sameOrganizationKey(p, keyId),
    recordExchange: async (p, e) => (await open()).recordExchange(p, e),
    acceptedExchanges: async (p, peer, actions, since) => (await open()).acceptedExchanges(p, peer, actions, since),
  };
  const { projectId, site, audit, network } = rest;
  const clock = rest.now ? { now: rest.now } : {};
  const keys = peerKeys({ projectId, ...network, audit, ...clock, known: (domain) => service.knows(domain) });
  const door = signedRequests({ projectId, site, keys, exchanges: store, known: (domain) => service.knows(domain), audit, ...clock });
  const service: LinkService = linkService({ ...rest, store, exchanges: store, door });
  return { service, store };
}

export interface LinkRouteDeps {
  links: LinkService | undefined;
  /** The owner's switches, and where the change each makes is published. */
  sharing: Sharing | undefined;
  changeSets: ChangeSetService | undefined;
  projectId: string;
  env: Environment;
  runner: ActionRunner | undefined;
  operator: (request: Request, enabled: boolean, message: string) => Promise<ActorRef | Response>;
  strictBody: (request: Request, keys: readonly string[]) => Promise<Record<string, unknown> | null>;
  denied: (e: PolicyDeniedError, request: Request) => Response;
  readCapped: (request: Request, max: number) => Promise<Uint8Array | null>;
  /** The signed-in person for a page, or the response that sends them to sign in. */
  person: (request: Request, page: Request) => Promise<{ by: ActorRef; who: string } | { response: Response }>;
  formToken: (request: Request) => { token: string; setCookie?: string };
  /** Whether a form's token and origin are this site's; the message says what to do when not. */
  checkToken: (request: Request, token: string | null) => { ok: true } | { ok: false; message: string };
  stepUpUrl: (page: Request) => string | null;
  nonce: (request: Request) => string | undefined;
  textPage: (status: number, text: string) => Response;
  headers: Readonly<Record<string, string>>;
}

const PAGE = "/_enid/connected-sites";
const REQUEST_ID = /^[0-9a-f-]{36}$/;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 300;
const isIds = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 50 && v.every(isText);

/** The switch a form turns, or null when it does not name one. What it names is looked up in what is published. */
function turnOf(verb: string, form: URLSearchParams): Turn | null {
  const [what, collection, id, site, on] = ["what", "collection", "form", "site", "on"].map((k) => form.get(k) ?? "") as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (on !== "1" && on !== "0") return null;
  if (verb === "share" && (what === "times" || what === "customers") && isText(collection)) return { what, collection, on: on === "1" };
  return verb === "pass" && isText(id) && isText(site) ? { what: "pass", form: id, site, on: on === "1" } : null;
}

export function linkRoutes(deps: LinkRouteDeps) {
  const { links } = deps;
  const SIGN_IN = "Sign in to see and change this site's connections.";
  /** A failure is logged once a minute at most: anyone can send a message. */
  const told = windowLimiter({ limit: 1 });

  const answer = async (request: Request, run: () => Promise<unknown>): Promise<Response> => {
    try {
      return json(200, await run());
    } catch (e) {
      if (e instanceof PolicyDeniedError) return deps.denied(e, request);
      if (e instanceof LinkError) return json(e.status, { error: e.message });
      throw e;
    }
  };

  /** The page itself, for wherever a form was sent from. */
  const pageRequest = (request: Request) => new Request(new URL(PAGE, request.url), { headers: request.headers });
  async function page(
    request: Request,
    person: { by: ActorRef; who: string },
    notice?: ConnectedSitesNotice,
    status = 200,
  ): Promise<Response> {
    if (!links) return json(404, { error: "No Enid handler here. This app has no connections." });
    let list;
    let switches = null;
    try {
      list = await links.list(person.by);
      if (deps.sharing && deps.changeSets) switches = await deps.sharing.view();
    } catch (e) {
      if (e instanceof PolicyDeniedError) return deps.textPage(403, `You may not see this site's connections (${e.reason}).`);
      if (e instanceof LinkError) return deps.textPage(e.status, e.message);
      throw e;
    }
    const { token, setCookie } = deps.formToken(request);
    return new Response(
      renderConnectedSites(
        { ...list, switches },
        { who: person.who, csrf: token, nonce: deps.nonce(request), ...(notice ? { notice } : {}) },
      ),
      {
        status,
        headers: { ...deps.headers, ...(setCookie ? { "Set-Cookie": setCookie } : {}) },
      },
    );
  }

  /** Turns one of the owner's switches: a change set like any other, live at once when they may publish it. */
  async function flip(request: Request, person: { by: ActorRef; who: string }, t: Turn): Promise<Response> {
    const { sharing, changeSets, projectId, env } = deps;
    if (!sharing || !changeSets || !links) return deps.textPage(404, "This app has no switches.");
    const { by } = person;
    const error = (text: string, status: number, link?: { href: string; label: string }) =>
      page(request, person, { kind: "error", text, ...(link ? { link } : {}) }, status);
    const waits = { href: "/_enid/approvals", label: "See what waits" };
    if (t.what === "pass" && t.on && !(await links.passesTo(t.site)))
      return error(`Your connection with ${t.site} does not let you send it customers. Connect again, and tick that it takes them.`, 409);
    const turned = await sharing.turn(t);
    if (!turned.ok) return error(turned.error, 409);
    if (!turned.change) return page(request, person, { kind: "done", text: "It is that way already. Nothing changed." });
    const input = { projectId, ...turned.change };
    // Asked first, so that a sign-in that is too old leaves no change behind to press again.
    const first = await changeSets.check(input, by);
    if (first.reason === "step_up_required" || first.reason === "step_up_to_publish") throw new PolicyDeniedError("step_up_required");
    const made = await changeSets.propose(input, by);
    if (made.status === "invalid") return error(made.findings[0]?.message ?? "Your site cannot be changed this way.", 409);
    try {
      const r = await approveAndPublish({ changeSets, projectId, id: made.id, by, env });
      if (!("done" in r)) return error(r.notice.text, r.status, waits);
    } catch (e) {
      if (!(e instanceof PolicyDeniedError)) throw e;
      return error("Nothing has changed yet. It waits for someone who may approve it.", 403, waits);
    }
    const said =
      t.what === "pass"
        ? t.on
          ? `On. Your form now has a box that lets a visitor send their details to ${t.site} too.`
          : `Off. Your form no longer offers to send anything to ${t.site}.`
        : t.what === "times"
          ? t.on
            ? "On. Sites you connect with can ask which times are free."
            : "Off. No other site can ask which times are free."
          : t.on
            ? "On. Sites you connect with can send you customers."
            : "Off. No other site can send you customers.";
    return page(request, person, { kind: "done", text: `${said} You can undo it like any other change.` });
  }

  return {
    /** GET /_enid/connected-sites and GET /_enid/api/links, or null when the route is not one of these. */
    async get(request: Request, route: string): Promise<Response | null> {
      if (route === "connected-sites") {
        if (!links) return json(404, { error: "No Enid handler here. This app has no connections." });
        const person = await deps.person(request, pageRequest(request));
        return "response" in person ? person.response : page(request, person);
      }
      if (route !== "api/links") return null;
      const by = await deps.operator(request, Boolean(links), SIGN_IN);
      return by instanceof Response || !links ? (by as Response) : answer(request, () => links.list(by));
    },

    /** POST /_enid/links/<message>: from another site, before any browser rule. Its signature is all that counts. */
    async signed(request: Request, path: string): Promise<Response> {
      if (!links || !deps.runner) return json(404, { error: "This site does not take connections." });
      const body = await deps.readCapped(request, MAX_LINK_BODY);
      if (!body) return json(413, { error: `Send at most ${MAX_LINK_BODY} bytes.`, code: "malformed" });
      try {
        const r = await links.receive({ method: request.method, url: request.url, headers: request.headers, body }, path, deps.runner);
        return r
          ? json(r.status, r.body)
          : json(404, { error: "No such message. Sites send offer, request, approved, ended, or actions/<id>." });
      } catch (e) {
        // The other site learns that it failed, never why: a LinkError here is about this site's own settings.
        if (told.hit("*").ok) console.error("enid: a message from another site failed", e);
        return json(e instanceof LinkError ? 503 : 500, { error: "This site could not answer. Try again later, with a new signature." });
      }
    },

    /** POST /_enid/api/links and /_enid/api/links/<action>, after the cross-site check. */
    async post(request: Request, action: string | undefined): Promise<Response> {
      const fields: Record<string, readonly string[]> = {
        "": ["site", "use", "offer", "days"],
        look: ["site"],
        approve: ["site", "request"],
        end: ["site", "request"],
        tell: ["site"],
      };
      const allowed = Object.hasOwn(fields, action ?? "") && action !== "" ? fields[action ?? ""] : undefined;
      if (!allowed) return json(404, { error: "Use POST /_enid/api/links, or /look, /approve, /end, or /tell under it." });
      const by = await deps.operator(request, Boolean(links), SIGN_IN);
      if (by instanceof Response || !links) return by as Response;
      const body = await deps.strictBody(request, allowed);
      const { site, request: id, use = [], offer = [], days } = body ?? {};
      if (!body || !isText(site)) return json(400, { error: `Send {${allowed.map((k) => `"${k}"`).join(", ")}} and nothing else.` });
      if (action === "look") return answer(request, () => links.look(by, site));
      if (action === "tell") return answer(request, () => links.tell(by, site));
      if (action === undefined) {
        if (!isIds(use) || !isIds(offer) || !(days === undefined || typeof days === "number"))
          return json(400, { error: 'Send {"site": "table.example", "use": ["<its action>"], "offer": ["<action here>"], "days"?: 90}.' });
        return answer(request, () => links.ask(by, { site, use, offer, ...(days === undefined ? {} : { days }) }));
      }
      if (typeof id !== "string" || !REQUEST_ID.test(id))
        return json(400, { error: 'Send {"site": "...", "request": "..."}, both as GET /_enid/api/links shows them.' });
      return answer(request, () => (action === "approve" ? links.approve(by, site, id) : links.end(by, site, id)));
    },

    /** POST /_enid/connected-sites/look | ask | approve | end | tell | share | pass: the page's own forms. */
    async form(request: Request, rest: readonly string[]): Promise<Response> {
      const fields: Record<string, readonly string[]> = {
        look: ["site"],
        ask: ["site", "use", "offer", "days"],
        approve: ["site", "request"],
        end: ["site", "request"],
        tell: ["site"],
        share: ["what", "collection", "on"],
        pass: ["site", "form", "on"],
      };
      const verb = rest[0] ?? "";
      const allowed = rest.length === 1 && Object.hasOwn(fields, verb) ? fields[verb] : undefined;
      if (!links || !allowed) return deps.textPage(404, `Use the buttons on ${PAGE}.`);
      const raw = await deps.readCapped(request, 32 * 1024);
      if (!raw) return deps.textPage(413, "That form is too large.");
      const form = new URLSearchParams(new TextDecoder().decode(raw));
      const checked = deps.checkToken(request, form.get("csrf"));
      if (!checked.ok) return deps.textPage(403, checked.message);
      // Strict: each button sends its own fields, and only the tick boxes more than once (rule 6).
      const keys = [...form.keys()];
      const once = keys.filter((k) => k !== "use" && k !== "offer");
      if (keys.some((k) => k !== "csrf" && !allowed.includes(k)) || new Set(once).size !== once.length)
        return deps.textPage(400, `This form sends ${allowed.join(", ")} and nothing else. Use the buttons on ${PAGE}.`);
      const person = await deps.person(request, pageRequest(request));
      if ("response" in person) return person.response;
      const { by } = person;
      const site = form.get("site") ?? "";
      const id = form.get("request") ?? "";
      const [use, offer] = [form.getAll("use"), form.getAll("offer")];
      const days = form.get("days");
      const turn = turnOf(verb, form);
      if (verb === "share" || verb === "pass") {
        if (!turn) return deps.textPage(400, `Use the buttons on ${PAGE}.`);
      } else if (!isText(site) || !isIds(use) || !isIds(offer) || (allowed.includes("request") && !REQUEST_ID.test(id)))
        return page(request, person, { kind: "error", text: "Name the other site by its address, such as table.example." }, 400);
      try {
        if (turn) return await flip(request, person, turn);
        if (verb === "look") {
          const seen = await links.look(by, site);
          const { token, setCookie } = deps.formToken(request);
          return new Response(renderOffer(seen, { who: person.who, csrf: token, nonce: deps.nonce(request) }), {
            headers: { ...deps.headers, ...(setCookie ? { "Set-Cookie": setCookie } : {}) },
          });
        }
        const done =
          verb === "ask"
            ? await links.ask(by, { site, use, offer, ...(days ? { days: Number(days) } : {}) })
            : verb === "approve"
              ? await links.approve(by, site, id)
              : verb === "end"
                ? await links.end(by, site, id)
                : await links.tell(by, site);
        const said = {
          ask: `Sent. ${done.connection.site} can use nothing until its owner approves.`,
          approve: `You are connected with ${done.connection.site}.`,
          end: `Done. ${done.connection.site} can use nothing here from now on.`,
          tell: `${done.connection.site} has been told.`,
        }[verb as "ask" | "approve" | "end" | "tell"];
        return done.problem === null
          ? page(request, person, { kind: "done", text: said })
          : page(request, person, {
              kind: "error",
              text:
                verb === "ask"
                  ? `Your request is kept here, but it was not delivered. ${done.problem}`
                  : `${verb === "tell" ? "" : `${said} But it has not heard yet. `}${done.problem}`,
            });
      } catch (e) {
        if (e instanceof PolicyDeniedError) {
          const again = e.reason === "step_up_required" ? deps.stepUpUrl(pageRequest(request)) : null;
          const text =
            e.reason === "step_up_required"
              ? `${turn ? "To change what other sites can do" : "To connect with another site"}, first confirm it is you. Then press the button again.`
              : `That was refused: ${e.reason}. ${e.message}`;
          return page(
            request,
            person,
            { kind: "error", text, ...(again ? { link: { href: again, label: "Confirm it is you" } } : {}) },
            403,
          );
        }
        if (e instanceof LinkError) return page(request, person, { kind: "error", text: e.message }, e.status === 502 ? 200 : e.status);
        if (e instanceof ChangeSetError) return page(request, person, { kind: "error", text: e.message }, 409);
        throw e;
      }
    },
  };
}
