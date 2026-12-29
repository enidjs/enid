/**
 * Connections with other sites (BUILD_PLAN M4-9; SPEC §11.4; threats T-11, T-22, T-23).
 * Security-critical: change only with tests.
 *
 * - One site asks, naming what it wants to use there and what it offers; the other site's owner
 *   approves or declines. Asking is agreeing, so both owners have agreed to the same terms, and an
 *   approval carries the hash of them: changed terms are another request.
 * - A request grants nothing. It is one stored row, and how many there can be is limited.
 * - Messages between sites are signed (signatures.ts) and come in through signedRequests alone.
 *   Judging one changes nothing; only after its nonce is recorded is it acted on.
 * - A call to an action is covered or not by linkCovers (core), from the stored connection read at
 *   that moment, and decided by decide(). So ending a connection counts from the next call on,
 *   whether or not the other site has heard.
 * - The change is made here first, then the other site is told. When it cannot be reached the
 *   change stands, and the list shows that it was not told, with a way to tell it again.
 * - What another site says of itself and of its actions is kept as its words, and what it answers
 *   in an error is never shown: this site says in its own words what went wrong.
 */
import {
  LINK_LIMITS,
  LinkApproval,
  LinkEnd,
  LinkOffer,
  LinkRequest,
  SharedConsent,
  decide,
  formatOfAction,
  isReferral,
  isSiteDomain,
  latestExpiry,
  linkCovers,
  linkState,
  linkTerms,
  listedLinks,
  plainWords,
  sameLinkTerms,
  siteDomain,
  type ActionDef,
  type Actor,
  type ActorRef,
  type AuditEvent,
  type Classification,
  type ConnectedSites,
  type DataClass,
  type ExchangeStore,
  type Id,
  type LinkCover,
  type LinkState,
  type LinkedAction,
  type PolicyContextProvider,
  type ProjectControl,
  type RecordStore,
  type SiteLink,
  type SiteLinkStore,
  type VerifiedRequest,
} from "@enidjs/core";
import { z } from "zod";
import { decideSiteCall, type ActionRunner } from "./actions";
import { PolicyDeniedError } from "./changesets";
import { APP_CALLER, EgressError, egressGuard, type EgressCaller, type EgressGuardDeps } from "./egress";
import type { Judgement, SignedRequests } from "./peers";
import { tokenGuard } from "./policy";
import { sha256Hex, signRequest, type ReceivedRequest, type SiteSigner } from "./signatures";
import type { KeyProvider } from "./keys";
import { connectedSites, type Posted, type SiteCaller } from "./site-calls";
import { SiteKeyError } from "./site-keys";

/** Most bytes one signed message may carry: a request with 50 offers of the longest description fits. */
export const MAX_LINK_BODY = 256 * 1024;

export class LinkError extends Error {
  override name = "LinkError";
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;

/** Making a connection lets another party in: a security change, so it needs a recent sign-in. */
const CONNECT: Classification = { rung: 0, riskClass: "security", destructive: false, routing: false, touched: [] };
/** Looking, declining, and ending give nothing away and must be quick: no recent sign-in. */
const QUICK: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
/** What stops a request before any of it leaves. */
const NOT_SENT: ReadonlySet<string> = new Set([
  "denied",
  "invalid_request",
  "destination_not_allowed",
  "address_blocked",
  "dns_failed",
  "circuit_open",
  "secret",
  "budget_stopped",
]);
const SYSTEM = { type: "system", id: "system:links" } as const;
const CALLER: EgressCaller = Object.freeze({ ...APP_CALLER, actor: Object.freeze({ ...SYSTEM }) as Actor });
/** Who approved, when the owner's setting did (sameOrganization). */
const BY_POLICY = "policy:same_organization";

const Hello = z.object({ v: z.literal(1) }).strict();
const SiteCall = z
  .object({
    v: z.literal(1),
    key: z.string().regex(/^[A-Za-z0-9_.:-]{16,128}$/),
    input: z.record(z.string(), z.unknown()),
    /** With a referral only: the record that the person agreed (M4-10). */
    consent: SharedConsent.optional(),
  })
  .strict();
/** Why a site did not take a message, as sites tell each other. The words are each site's own. */
const Code = z.enum([
  "connected",
  "too_many",
  "other_terms",
  "not_offered",
  "wrong_terms",
  "not_waiting",
  "malformed",
  "denied",
  "replayed",
]);
type Code = z.infer<typeof Code>;

/** An answer to another site. */
export interface SiteAnswer {
  status: number;
  body: Record<string, unknown>;
}
const no = (status: number, code: Code, error: string): SiteAnswer => ({ status, body: { error, code } });

/** A connection as an operator sees it. */
export interface LinkView {
  id: Id;
  /** The other site's proven domain. */
  site: string;
  /** What it calls itself: its own words. */
  calledItself: string | null;
  /** Names these terms: approving and ending send it back, so a button never acts on other terms. */
  request: string;
  state: LinkState;
  askedBy: "us" | "peer";
  /**
   * What it may use here (once connected), in this site's words. description is null for an action this
   * site no longer has; off: its owner turned it off, so it is refused until they turn it on again.
   */
  theyMay: { id: string; description: string | null; dataClasses: DataClass[]; off?: true }[];
  /** What this site may use there, in that site's words. */
  weMay: LinkedAction[];
  dataClasses: DataClass[];
  askedAt: string;
  expiresAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  endedAt: string | null;
  endedBy: "us" | "peer" | null;
  /** The other site has not taken this site's latest news of it: tell it again. */
  notTold: boolean;
}

export interface LinkServiceDeps {
  projectId: Id;
  /** This site's own public address. */
  site: string;
  /** What this site calls itself. */
  name?: string | null;
  store: SiteLinkStore;
  exchanges: ExchangeStore;
  /** The app's actions: those with expose "linked" can be part of a connection. */
  actions: readonly AnyAction[];
  /**
   * Whether an action is offered now, for one with a switch (sharing.ts). Null means it has none, so it
   * always is. Asked at every call: one turned off is refused from the next call on.
   */
  isOn?: (actionId: string) => Promise<boolean | null>;
  door: SignedRequests;
  sign: SiteSigner;
  network: Pick<EgressGuardDeps, "resolve" | "transport" | "refuseHosts">;
  control: Pick<ProjectControl, "isFrozen">;
  /** The app's records: where the consent that goes with a referral is read (M4-10). Without them, none is sent. */
  records?: Pick<RecordStore, "getRecord">;
  /** The records key, to see that the details sent are the ones in that record. */
  keys?: KeyProvider;
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  /** "approve": a request signed with the key of another project of this organization is approved by itself. */
  sameOrganization?: "approve";
  now?: () => Date;
}

const encoder = new TextEncoder();
function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}
const issues = (e: z.ZodError) =>
  e.issues
    .map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`)
    .join("; ")
    .slice(0, 500);
const union = (lists: readonly (readonly DataClass[])[]): DataClass[] => [...new Set(lists.flat())].sort();
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

export function linkService(deps: LinkServiceDeps) {
  const { projectId, store } = deps;
  const now = deps.now ?? (() => new Date());
  const policy = tokenGuard(deps.policy);
  /** Every action that could be offered, and offering(): those that are now. */
  const known = new Map(deps.actions.filter((a) => a.expose === "linked" && a.dataClasses?.length).map((a) => [a.id, a]));
  const offering = async (): Promise<Map<string, AnyAction>> => {
    const on = new Map<string, AnyAction>();
    for (const [id, a] of known) if ((await deps.isOn?.(id)) !== false) on.set(id, a);
    return on;
  };
  const ours = async (): Promise<LinkedAction[]> =>
    [...(await offering()).values()]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, LINK_LIMITS.actions)
      .map((a) => ({ id: a.id, description: plainWords(a.description, 600) || a.id, dataClasses: union([a.dataClasses ?? []]) }));

  const audit = (actor: Actor, action: string, decision: "allow" | "deny", reason: string, target: string) =>
    deps.audit({ at: now().toISOString(), projectId, actor, action, decision, reason, target: target.slice(0, 200) });
  const siteActor = (peer: string): Actor => ({ type: "app", id: peer, tier: "identified" });

  /**
   * Decides an operator's action, and refuses anything but allow: connections have no approval queue.
   * Ending one is decided as if the project were not frozen, as the freeze switch is: it only takes
   * access away, which is what an owner needs in an emergency. Everything else is a write like any other.
   */
  async function allowed(by: ActorRef, action: string, classification: Classification, target: string, ending = false) {
    const ctx = await policy.policyContext(projectId, by, classification);
    const d = ctx
      ? decide({
          ...ctx,
          projectFrozen: !ending && (ctx.projectFrozen === true || (await deps.control.isFrozen(projectId))),
          capability: "links.manage",
          classification,
        })
      : { decision: "deny" as const, reason: "unknown_actor" };
    const actor: Actor = ctx?.actor ?? { type: by.type, id: by.id };
    if (d.decision !== "allow") {
      await audit(actor, action, "deny", d.reason, target);
      throw new PolicyDeniedError(d.reason);
    }
    return { actor, done: (reason = d.reason) => audit(actor, action, "allow", reason, target) };
  }

  /** What the site itself may do about connections now: nothing new while it is frozen. */
  const bySystem = async (): Promise<Judgement> => {
    const d = decide({
      actor: SYSTEM,
      granted: [],
      capability: "links.manage",
      classification: CONNECT,
      projectFrozen: await deps.control.isFrozen(projectId),
    });
    return { allow: d.decision === "allow", reason: d.reason };
  };

  const home = (): string => {
    const domain = siteDomain(deps.site);
    if (!domain)
      throw new LinkError("This site has no public https address yet, so it cannot connect with others. Set ENID_RESOURCE to it.", 409);
    return domain;
  };
  const otherSite = (given: string): string => {
    const domain = siteDomain(given.trim()) ?? given.trim().toLowerCase();
    if (!isSiteDomain(domain)) throw new LinkError("Name the other site by its address, such as table.example.");
    if (domain === home()) throw new LinkError("That is this site. Name another one.");
    return domain;
  };
  const stored = async (given: string): Promise<SiteLink> => {
    const peer = otherSite(given);
    const link = await store.siteLink(projectId, peer);
    if (!link) throw new LinkError(`This site has no connection with ${peer}, and no request from it.`, 404);
    return link;
  };
  const termsOf = async (l: SiteLink): Promise<string> => {
    const theirs = l.peerActions.map((a) => a.id);
    const asked = l.askedBy === "us";
    return sha256Hex(
      encoder.encode(
        linkTerms({
          request: l.request,
          asker: asked ? home() : l.peer,
          receiver: asked ? l.peer : home(),
          asks: asked ? theirs : l.scopes,
          offers: asked ? l.scopes : theirs,
          dataClasses: l.dataClasses,
          expiresAt: l.expiresAt,
        }),
      ),
    );
  };

  /* ---------- to another site ---------- */

  type Sent = { ok: true; body: unknown } | { ok: false; why: string };
  /** What went wrong, in this site's words. What the other site wrote is not repeated. */
  function problem(peer: string, status: number, body: unknown): string {
    const code = Code.safeParse((body as { code?: unknown } | null)?.code).data;
    if (code === "connected")
      return `${peer} says it is connected with this site already. Its owner can end that connection, and then you can ask again.`;
    if (code === "too_many") return `${peer} takes no more requests for now. Try again later.`;
    if (code === "not_offered") return `${peer} no longer offers one of these. Look at what it offers again.`;
    if (code === "other_terms" || code === "wrong_terms") return `${peer} did not accept these terms. End this request and ask again.`;
    if (code === "not_waiting") return `${peer} is no longer waiting for this answer. Its owner can ask again.`;
    if (status === 401 || status === 503)
      return `${peer} could not check this site's signature. It reads this site's public keys at https://${siteDomain(deps.site) ?? "this site"}/_enid/jwks.json: check that they open from outside.`;
    if (status === 404) return `${peer} does not take connections. It may not run Enid, or it runs an earlier version.`;
    if (status === 403) return `${peer} does not take this now. Its owner may have paused changes there.`;
    return `${peer} answered with an error (${status}). Try again later.`;
  }

  async function send(peer: string, message: "offer" | "request" | "approved" | "ended", body: Record<string, unknown>): Promise<Sent> {
    const { status, body: answer } = await post(peer, message, body, { action: `links/${message}` });
    if (status === null) return { ok: false, why: `${peer} could not be reached. Check the address, or try again later.` };
    return status === 200 ? { ok: true, body: answer } : { ok: false, why: problem(peer, status, answer) };
  }

  /** The one way out: signed, through the egress guard to that one site, and recorded. */
  async function post(
    peer: string,
    path: string,
    body: Record<string, unknown>,
    about: { action: string; linkId?: string; consentRef?: string },
  ): Promise<Posted> {
    const url = `https://${peer}/_enid/links/${path}`;
    const bytes = encoder.encode(JSON.stringify(body));
    let signed;
    try {
      signed = await signRequest(
        { method: "POST", url, body: bytes },
        { from: deps.site, signer: deps.sign, ...(deps.now ? { now: deps.now } : {}) },
      );
    } catch (e) {
      if (e instanceof SiteKeyError) throw new LinkError(e.message, e.status);
      throw e;
    }
    // A guard for that one site: whatever address was typed, private ones and model providers are refused.
    const fetch = egressGuard({
      projectId,
      ...deps.network,
      allow: [peer],
      audit: deps.audit,
      ...(deps.now ? { now: deps.now } : {}),
    }).fetchFor(CALLER);
    let status: number | null = null;
    let answer: unknown;
    let left = true;
    try {
      const res = await fetch({
        url,
        method: "POST",
        headers: { ...signed.headers, "content-type": "application/json" },
        body: bytes,
        redirects: 0,
        timeoutMs: 15_000,
        maxBytes: MAX_LINK_BODY,
      });
      status = res.status;
      answer = parseJson(res.body);
    } catch (e) {
      if (!(e instanceof EgressError)) throw e;
      left = !NOT_SENT.has(e.code);
    }
    await deps.exchanges.recordExchange(projectId, {
      direction: "outbound",
      peer,
      ...about,
      nonce: signed.nonce,
      requestHash: signed.requestHash,
      status: status === 200 ? "accepted" : status !== null && status < 500 ? "denied" : "failed",
      reason: status === null ? (left && about.linkId ? "no_answer" : "not_reached") : `status_${status}`,
    });
    return { status, body: answer, left: status !== null || left };
  }

  const untold = (l: SiteLink, state = linkState(l, now())): "request" | "approved" | "ended" | null => {
    if (l.toldAt) return null;
    if (state === "waiting") return l.askedBy === "us" ? "request" : null;
    if (state === "connected") return l.askedBy === "peer" ? "approved" : null;
    return state === "ended" && l.endedBy === "us" ? "ended" : null;
  };

  /** Tells the other site this site's latest news of a connection, if it has not taken it yet. Null when there is nothing to tell. */
  async function tellPeer(l: SiteLink): Promise<Sent | null> {
    const news = untold(l);
    if (!news) return null;
    const mine = new Map((await ours()).map((a) => [a.id, a]));
    const body =
      news === "request"
        ? {
            v: 1,
            request: l.request,
            name: deps.name ? plainWords(deps.name, 120) || null : null,
            asks: l.peerActions.map((a) => a.id),
            offers: l.scopes.map((id) => mine.get(id)).filter((a) => a !== undefined),
            dataClasses: l.dataClasses,
            expiresAt: l.expiresAt,
          }
        : news === "approved"
          ? { v: 1, request: l.request, terms: await termsOf(l) }
          : { v: 1, request: l.request };
    const sent = await send(l.peer, news, body);
    if (sent.ok) await store.toldLink(projectId, l, now());
    return sent;
  }

  /* ---------- from another site ---------- */

  type Taken<T> = { ok: true; from: VerifiedRequest; value: T } | { ok: false; answer: SiteAnswer };
  /** The one way in: signature, then `judge`, then the nonce. The body is read strictly, and a wrong one is refused as policy is. */
  async function take<T>(
    request: ReceivedRequest,
    action: string,
    schema: z.ZodType<T>,
    judge: (from: VerifiedRequest, value: T) => Promise<Judgement>,
  ): Promise<Taken<T>> {
    const parsed = schema.safeParse(parseJson(request.body));
    const r = await deps.door.receive(request, action, async (from) =>
      parsed.success ? judge(from, parsed.data) : { allow: false, reason: "malformed" },
    );
    if (r.ok && parsed.success) return { ok: true, from: r.request, value: parsed.data };
    if (!parsed.success && (r.ok || r.code === "denied"))
      return {
        ok: false,
        answer: no(400, "malformed", `The message is not as expected: ${issues(parsed.error)}. Unknown fields are refused.`),
      };
    const refused = r as Exclude<typeof r, { ok: true }>;
    return { ok: false, answer: { status: refused.status, body: { error: refused.error, code: refused.code } } };
  }

  async function requested(request: ReceivedRequest): Promise<SiteAnswer> {
    const t = await take(request, "links/request", LinkRequest, bySystem);
    if (!t.ok) return t.answer;
    const { peer, keyId } = t.from;
    const r = t.value;
    const at = now();
    const refuse = async (status: number, code: Code, error: string) => {
      await audit(siteActor(peer), "link.request", "deny", code, peer);
      return no(status, code, error);
    };
    const offered = await offering();
    const mine = r.asks.map((id) => offered.get(id));
    // One answer for a private action and one that does not exist.
    if (mine.some((a) => a === undefined))
      return refuse(422, "not_offered", "This site does not offer one of these actions. POST /_enid/links/offer lists what it offers.");
    const needed = union([...mine.map((a) => a?.dataClasses ?? []), ...r.offers.map((o) => o.dataClasses)]);
    if (!sameSet(needed, r.dataClasses))
      return refuse(422, "wrong_terms", `dataClasses must be exactly the classes these actions handle: ${needed.join(", ")}.`);
    const until = Date.parse(r.expiresAt);
    if (!(until > at.getTime() && until <= latestExpiry(at)))
      return refuse(422, "wrong_terms", `expiresAt must be in the future, and at most ${LINK_LIMITS.maxDays} days from now.`);
    const before = await store.siteLink(projectId, peer);
    const result = await store.askForLink(
      projectId,
      {
        peer,
        request: r.request.toLowerCase(),
        askedBy: "peer",
        peerName: r.name,
        scopes: r.asks,
        peerActions: r.offers,
        dataClasses: r.dataClasses,
        expiresAt: new Date(until).toISOString(),
      },
      null,
      at,
    );
    if (result === "connected")
      return refuse(409, "connected", "These sites are connected already. End that connection before asking for another.");
    if (result === "other_terms") return refuse(409, "other_terms", "This request was sent before with other terms. Use a new request id.");
    if (result === "too_many_today")
      return refuse(429, "too_many", `A site may ask ${LINK_LIMITS.asksPerDay} times in 24 hours. Try again tomorrow.`);
    if (result !== "stored") return refuse(429, "too_many", "Too many requests wait for this site's owner. Try again tomorrow.");
    await audit(siteActor(peer), "link.request", "allow", "stored", peer);

    const link = await store.siteLink(projectId, peer);
    if (!link || link.request !== r.request.toLowerCase()) return no(409, "not_waiting", "Another request took this one's place.");
    // Sites of one organization, when its owner chose so: the key that signed is one of this organization's own.
    // Only the first time, or after a connection ran out or the other site ended it: once a person here
    // has ended or declined one, and until a person approves again, nothing comes back by itself.
    const untouched = before === null || linkState(before, at) === "expired" || (before.endedBy === "peer" && before.approvedAt !== null);
    if (
      untouched &&
      deps.sameOrganization === "approve" &&
      linkState(link, at) === "waiting" &&
      (await store.sameOrganizationKey(projectId, keyId))
    ) {
      const may = await bySystem();
      if (may.allow && (await store.activateLink(projectId, link, BY_POLICY, now()))) {
        await audit(SYSTEM, "link.approve", "allow", "same_organization", peer);
        const live = await store.siteLink(projectId, peer);
        // Told as an owner's approval is, by a signed message; if that fails the list says so.
        if (live) await tellPeer(live).catch(() => null);
      }
    }
    return { status: 200, body: { v: 1, status: "received" } };
  }

  async function approvedThere(request: ReceivedRequest): Promise<SiteAnswer> {
    let paused = false;
    const t = await take(request, "links/approved", LinkApproval, async (from, a) => {
      const may = await bySystem();
      paused = !may.allow;
      if (!may.allow) return may;
      const link = await store.siteLink(projectId, from.peer);
      // Only what this site asked for, still waits for, and in these very terms.
      if (!link || link.askedBy !== "us" || link.request !== a.request.toLowerCase()) return { allow: false, reason: "not_asked" };
      if (link.status === "active") return { allow: true, reason: "already_connected", linkId: link.id };
      if (linkState(link, now()) !== "waiting") return { allow: false, reason: "not_waiting", linkId: link.id };
      if ((await termsOf(link)) !== a.terms) return { allow: false, reason: "other_terms", linkId: link.id };
      return { allow: true, reason: "approved_there", linkId: link.id };
    });
    if (!t.ok)
      return t.answer.body.code === "denied" && !paused ? { ...t.answer, body: { ...t.answer.body, code: "not_waiting" } } : t.answer;
    const { peer } = t.from;
    const link = await store.siteLink(projectId, peer);
    const request0 = t.value.request.toLowerCase();
    if (link?.request === request0 && link.status === "active") return { status: 200, body: { v: 1, status: "connected" } };
    if (!link || !(await store.activateLink(projectId, { id: link.id, request: request0, askedBy: "us" }, null, now())))
      return no(409, "not_waiting", "This site no longer waits for that approval.");
    await audit(siteActor(peer), "link.connect", "allow", "approved_there", peer);
    return { status: 200, body: { v: 1, status: "connected" } };
  }

  async function endedThere(request: ReceivedRequest): Promise<SiteAnswer> {
    // Taken whatever the state of this site, a freeze included: the other site takes back its own agreement.
    const t = await take(request, "links/ended", LinkEnd, async () => ({ allow: true, reason: "ended_there" }));
    if (!t.ok) return t.answer;
    const { peer } = t.from;
    const link = await store.siteLink(projectId, peer);
    const over = link !== null && (await store.endLink(projectId, { id: link.id, request: t.value.request.toLowerCase() }, "peer", now()));
    if (over) await audit(siteActor(peer), "link.end", "allow", link.status === "active" ? "ended_there" : "withdrawn_or_declined", peer);
    return { status: 200, body: { v: 1, status: "ended" } };
  }

  const cover = async (peer: string, actionId: string, consentRef?: string): Promise<LinkCover> =>
    linkCovers(await store.siteLink(projectId, peer), {
      peer,
      action: (await offering()).get(actionId),
      now: now(),
      ...(consentRef ? { consentRef } : {}),
    });
  const referrals = [...known.values()].filter((a) => isReferral(a)).map((a) => a.id);

  async function called(request: ReceivedRequest, actionId: string, runner: ActionRunner): Promise<SiteAnswer> {
    const t = await take(request, actionId, SiteCall, async (from, asked) => {
      const c = await cover(from.peer, actionId, asked.consent?.ref);
      const d = decideSiteCall({
        peer: from.peer,
        // An action that is not offered is refused by its cover; the capability only fills the question.
        requires: known.get(actionId)?.requires ?? "graph.read",
        cover: c,
        frozen: await deps.control.isFrozen(projectId),
      });
      const about = { ...(c.linkId ? { linkId: c.linkId } : {}) };
      if (c.access !== "referral" || d.decision !== "allow") return { allow: d.decision === "allow", reason: d.reason, ...about };
      // Referrals fill the owner's list and wake deliveries, so one site sends only so many a day.
      const day = new Date(now().getTime() - 86_400_000);
      const taken = await deps.exchanges.acceptedExchanges(projectId, from.peer, referrals, day);
      if (taken >= LINK_LIMITS.referralsPerDay) return { allow: false, reason: "too_many_referrals", ...about };
      return { allow: true, reason: d.reason, ...about, ...(asked.consent ? { consentRef: asked.consent.ref } : {}) };
    });
    if (!t.ok) return t.answer;
    // Decided again by the runner, on the connection as it is then.
    const r = await runner.call(actionId, t.value.input, { type: "app", id: t.from.peer }, t.value.key, {
      verifiedSite: true,
      ...(t.value.consent ? { consent: t.value.consent } : {}),
    });
    return r.ok
      ? { status: 200, body: { v: 1, output: r.output as unknown, replayed: r.replayed } }
      : { status: r.status, body: { error: r.error, code: r.status === 403 ? "denied" : "malformed" } };
  }

  /* ---------- the owner ---------- */

  const view = (l: SiteLink, offered: ReadonlyMap<string, AnyAction>): LinkView => {
    const state = linkState(l, now());
    return {
      id: l.id,
      site: l.peer,
      calledItself: l.peerName,
      request: l.request,
      state,
      askedBy: l.askedBy,
      theyMay: l.scopes.map((id) => {
        const a = known.get(id);
        return {
          id,
          description: a?.description ?? null,
          dataClasses: union([a?.dataClasses ?? []]),
          ...(a && !offered.has(id) ? { off: true as const } : {}),
        };
      }),
      weMay: l.peerActions,
      dataClasses: l.dataClasses,
      askedAt: l.askedAt,
      expiresAt: l.expiresAt,
      approvedAt: l.approvedAt,
      approvedBy: l.approvedAt ? l.approvedBy : null,
      endedAt: l.endedAt,
      endedBy: l.endedBy,
      notTold: untold(l, state) !== null,
    };
  };
  /** The connection after a change, and what kept the other site from hearing of it (null when it has). */
  const after = async (peer: string, sent: Sent | null) => {
    const link = await stored(peer);
    return { connection: view(link, await offering()), problem: sent && !sent.ok ? sent.why : null };
  };

  async function offerOf(peer: string): Promise<LinkOffer> {
    const sent = await send(peer, "offer", { v: 1 });
    if (!sent.ok) throw new LinkError(sent.why, 502);
    const offer = LinkOffer.safeParse(sent.body);
    if (!offer.success)
      throw new LinkError(`${peer} answered in a way this site does not understand. It may run a later version of Enid.`, 502);
    return offer.data;
  }

  return {
    /** Whether an action can be called by a site, on its connection as it is now. For the action runner. */
    cover,

    /** Asks the sites this one is connected with, on someone's behalf (M4-10). */
    sites: (caller: SiteCaller): ConnectedSites =>
      connectedSites(
        {
          projectId,
          home,
          store,
          ...(deps.records ? { records: deps.records } : {}),
          ...(deps.keys ? { keys: deps.keys } : {}),
          frozen: () => deps.control.isFrozen(projectId),
          audit: deps.audit,
          now,
          post,
        },
        caller,
      ),

    /** Whether this site may pass a customer on to that one now: a live connection that includes it. */
    async passesTo(peer: string): Promise<boolean> {
      const l = await store.siteLink(projectId, peer);
      return l !== null && linkState(l, now()) === "connected" && l.peerActions.some((a) => formatOfAction(a.id) === "network/lead@1");
    },

    /** Whether this site knows that one: connected with it, or asked it. For the look-up of its keys, and how much it may send. */
    async knows(peer: string): Promise<boolean> {
      const l = await store.siteLink(projectId, peer);
      return l !== null && (l.status === "active" || (l.status === "requested" && l.askedBy === "us"));
    },

    /** A signed message from another site: offer, request, approved, ended, or actions/<id>. Null when there is no such route. */
    async receive(request: ReceivedRequest, path: string, runner: ActionRunner): Promise<SiteAnswer | null> {
      if (path === "offer") {
        const t = await take(request, "links/offer", Hello, async () => ({ allow: true, reason: "public_to_sites" }));
        return t.ok
          ? { status: 200, body: { v: 1, name: deps.name ? plainWords(deps.name, 120) || null : null, actions: await ours() } }
          : t.answer;
      }
      if (path === "request") return requested(request);
      if (path === "approved") return approvedThere(request);
      if (path === "ended") return endedThere(request);
      const id = /^actions\/([a-z0-9][a-z0-9.-]{0,127})$/.exec(path)?.[1];
      return id ? called(request, id, runner) : null;
    },

    /** Every live connection and waiting request, the newest of what is over, and what this site offers. Needs graph.read. */
    async list(by: ActorRef): Promise<{ connections: LinkView[]; offers: LinkedAction[] }> {
      const ctx = await policy.policyContext(projectId, by, QUICK);
      const d = ctx ? decide({ ...ctx, capability: "graph.read" }) : { decision: "deny" as const, reason: "unknown_actor" };
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const offered = await offering();
      return { connections: (await store.siteLinks(projectId, now())).map((l) => view(l, offered)), offers: await ours() };
    },

    /** Asks another site what it offers: its name and actions, in its words. */
    async look(
      by: ActorRef,
      site: string,
    ): Promise<{ site: string; calledItself: string | null; theyOffer: LinkedAction[]; weOffer: LinkedAction[] }> {
      const peer = otherSite(site);
      const { done } = await allowed(by, "link.look", QUICK, peer);
      const offer = await offerOf(peer);
      await done();
      return { site: peer, calledItself: offer.name, theyOffer: offer.actions, weOffer: await ours() };
    },

    /**
     * Asks another site to connect: `use` are ids of its actions, `offer` ids of this site's. The
     * classes of data follow from the actions chosen; they are never chosen apart.
     */
    async ask(by: ActorRef, want: { site: string; use: string[]; offer: string[]; days?: number }) {
      const peer = otherSite(want.site);
      const days = want.days ?? LINK_LIMITS.maxDays;
      if (!Number.isInteger(days) || days < 1 || days > LINK_LIMITS.maxDays)
        throw new LinkError(`A connection lasts from 1 to ${LINK_LIMITS.maxDays} days.`);
      if (want.use.length + want.offer.length === 0) throw new LinkError("Choose at least one thing to use there, or to offer from here.");
      if (Math.max(want.use.length, want.offer.length) > LINK_LIMITS.actions)
        throw new LinkError(`Choose at most ${LINK_LIMITS.actions} on each side.`);
      if (new Set(want.use).size !== want.use.length || new Set(want.offer).size !== want.offer.length)
        throw new LinkError("Name each action once.");
      const { actor, done } = await allowed(by, "link.request", CONNECT, peer);
      const mine = (await ours()).filter((a) => want.offer.includes(a.id));
      if (mine.length !== want.offer.length)
        throw new LinkError("This site does not offer one of the actions you chose to connected sites.", 422);
      const there = want.use.length ? (await offerOf(peer)).actions : [];
      const theirs = there.filter((a) => want.use.includes(a.id));
      if (theirs.length !== want.use.length)
        throw new LinkError(`${peer} no longer offers one of these. Look at what it offers again.`, 422);
      const at = now();
      const result = await store.askForLink(
        projectId,
        {
          peer,
          request: globalThis.crypto.randomUUID(),
          askedBy: "us",
          peerName: null,
          scopes: mine.map((a) => a.id),
          peerActions: theirs,
          dataClasses: union([...mine, ...theirs].map((a) => a.dataClasses)),
          expiresAt: new Date(at.getTime() + days * 86_400_000).toISOString(),
        },
        `${actor.type}:${actor.id}`,
        at,
      );
      if (result === "connected")
        throw new LinkError(`This site is connected with ${peer} already. End that connection before asking for another.`, 409);
      if (result === "they_asked") throw new LinkError(`${peer} has asked to connect with this site. Answer that request first.`, 409);
      if (result !== "stored") throw new LinkError("The request was not kept. Try again.", 409);
      await done();
      return after(peer, await tellPeer(await stored(peer)));
    },

    /** Approves a waiting request from another site, in the terms it names. */
    async approve(by: ActorRef, site: string, request: string) {
      const peer = otherSite(site);
      const { actor, done } = await allowed(by, "link.approve", CONNECT, peer);
      const link = await stored(peer);
      if (link.request !== request || link.askedBy !== "peer" || linkState(link, now()) !== "waiting")
        throw new LinkError(`That request from ${peer} no longer waits: it was answered, withdrawn, replaced, or it lapsed.`, 409);
      const offered = await offering();
      const stale = link.scopes.some((id) => !offered.get(id)?.dataClasses?.every((c) => link.dataClasses.includes(c)));
      if (stale) throw new LinkError(`This site has changed what it offers since ${peer} asked. Decline, and let it ask again.`, 409);
      if (!(await store.activateLink(projectId, link, `${actor.type}:${actor.id}`, now())))
        throw new LinkError(`That request from ${peer} was answered or withdrawn a moment ago.`, 409);
      await done();
      return after(peer, await tellPeer(await stored(peer)));
    },

    /**
     * Ends it, whatever it is: declines a request, takes one back, or ends a connection. It counts
     * here from the next call on, whether or not the other site can be told, and on a frozen site too.
     */
    async end(by: ActorRef, site: string, request: string) {
      const peer = otherSite(site);
      const { done } = await allowed(by, "link.end", QUICK, peer, true);
      const link = await stored(peer);
      if (link.request !== request) throw new LinkError(`${peer} has sent another request since. Look at it before you decide.`, 409);
      if (!(await store.endLink(projectId, link, "us", now()))) return after(peer, null);
      await done(link.status === "active" ? "ended" : link.askedBy === "peer" ? "declined" : "withdrawn");
      return after(peer, await tellPeer(await stored(peer)));
    },

    /** Tells the other site again what it has not taken yet: the request, the approval, or the end. */
    async tell(by: ActorRef, site: string) {
      const peer = otherSite(site);
      // That it is over may be told from a frozen site; a request or an approval may not.
      const over = (await store.siteLink(projectId, peer))?.endedAt != null;
      const { done } = await allowed(by, "link.tell", QUICK, peer, over);
      const link = await stored(peer);
      // A new request since then is not what was decided.
      if (over && link.endedAt === null) throw new LinkError(`The connection with ${peer} changed a moment ago. Look at it again.`, 409);
      const sent = await tellPeer(link);
      if (sent) await done();
      return after(peer, sent);
    },
  };
}

export type LinkService = ReturnType<typeof linkService>;

/* ------------------------------------------------------------------------------------------ */
/* In memory: development and tests                                                           */
/* ------------------------------------------------------------------------------------------ */

/** Connections in this process's memory, with the same rules as the Postgres store. */
export function memorySiteLinks(): SiteLinkStore {
  type Row = SiteLink & { asks: number; asksSince: number };
  const DAY = 86_400_000;
  const byProject = new Map<string, Map<string, Row>>();
  const of = (projectId: string) => {
    let m = byProject.get(projectId);
    if (!m) byProject.set(projectId, (m = new Map()));
    return m;
  };
  const out = (row: Row): SiteLink => {
    const { asks, asksSince, ...link } = row;
    void [asks, asksSince];
    return structuredClone(link);
  };
  const find = (projectId: string, link: { id: string; request: string }) =>
    [...of(projectId).values()].find((r) => r.id === link.id && r.request === link.request);
  return {
    siteLinks: async (projectId, at) => listedLinks([...of(projectId).values()].map(out), at),
    siteLink: async (projectId, peer) => {
      const row = of(projectId).get(peer);
      return row ? out(row) : null;
    },
    async askForLink(projectId, link, by, at) {
      const rows = of(projectId);
      const old = rows.get(link.peer);
      if (old?.request === link.request) return sameLinkTerms(old, link) ? "stored" : "other_terms";
      const state = old && linkState(old, at);
      if (state === "connected") return "connected";
      const theirs = link.askedBy === "peer";
      if (!theirs && state === "waiting" && old?.askedBy === "peer") return "they_asked";
      const recent = old !== undefined && old.asks > 0 && old.asksSince > at.getTime() - DAY;
      const asks = recent ? old.asks : 0;
      if (theirs) {
        if (asks >= LINK_LIMITS.asksPerDay) return "too_many_today";
        const waiting = [...rows.values()].filter((r) => r.peer !== link.peer && r.askedBy === "peer" && linkState(r, at) === "waiting");
        if (waiting.length >= LINK_LIMITS.waiting) return "too_many_waiting";
      }
      rows.set(link.peer, {
        ...structuredClone(link),
        id: old?.id ?? globalThis.crypto.randomUUID(),
        status: "requested",
        askedAt: at.toISOString(),
        approvedBy: by,
        approvedAt: null,
        endedBy: null,
        endedAt: null,
        toldAt: null,
        asks: theirs ? asks + 1 : asks,
        asksSince: recent ? old.asksSince : at.getTime(),
      });
      return "stored";
    },
    async activateLink(projectId, link, by, at) {
      const row = find(projectId, link);
      if (!row || row.askedBy !== link.askedBy || linkState(row, at) !== "waiting") return false;
      Object.assign(row, { status: "active", approvedBy: by ?? row.approvedBy, approvedAt: at.toISOString(), toldAt: null });
      return true;
    },
    async endLink(projectId, link, by, at) {
      const row = find(projectId, link);
      if (!row || (row.status !== "requested" && row.status !== "active")) return false;
      Object.assign(row, { status: "revoked", endedBy: by, endedAt: at.toISOString(), toldAt: null });
      return true;
    },
    async toldLink(projectId, link, at) {
      const row = find(projectId, link);
      if (row) row.toldAt = at.toISOString();
    },
    sameOrganizationKey: async () => false,
  };
}

/** Exchanges in this process's memory: enough to refuse a replay while its signature could still pass. */
export function memoryExchanges(clock: () => Date = () => new Date()): ExchangeStore {
  // A signature is good for at most five minutes, and a minute for clocks that differ; twice that is kept.
  const KEEP_MS = 12 * 60_000;
  const seen = new Map<string, number>();
  /** When requests were accepted, by site and action, for a day. */
  const accepted = new Map<string, number[]>();
  const DAY = 86_400_000;
  return {
    async recordExchange(projectId, e) {
      const at = clock().getTime();
      for (const [k, t] of seen) {
        if (at - t < KEEP_MS) break;
        seen.delete(k);
      }
      const key = JSON.stringify([projectId, e.peer, e.nonce]);
      if (seen.has(key)) return false;
      seen.set(key, at);
      if (e.direction === "inbound" && e.status === "accepted") {
        const k = JSON.stringify([projectId, e.peer, e.action]);
        accepted.set(k, [...(accepted.get(k) ?? []).filter((t) => at - t < DAY), at]);
      }
      return true;
    },
    acceptedExchanges: async (projectId, peer, actions, since) =>
      actions.reduce((n, a) => n + (accepted.get(JSON.stringify([projectId, peer, a])) ?? []).filter((t) => t > since.getTime()).length, 0),
  };
}
