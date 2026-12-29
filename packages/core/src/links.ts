/**
 * Connections between sites (BUILD_PLAN M4-9; SPEC §11.4; threat T-22): the shapes shared by the
 * stores, the service and the pages, and the one rule that says whether a connection covers a call.
 * Pure. Security-critical: change only with tests.
 *
 * - One connection per other site. It lists what that site may call here (`scopes`), what this site
 *   may call there (`peerActions`), the classes of data that may cross, and when it ends. Both
 *   owners see the same terms and both must agree: whoever asks has agreed by asking.
 * - A request changes nothing by itself. Its terms are fixed: other terms are another request.
 * - The other site is named by its proven domain. What it calls itself, and how it describes its
 *   actions, are its own words: untrusted, plain, one line, and shown as words it said (T-23).
 */
import { z } from "zod";
import { DataClass, type ActionDef } from "./contracts";
import { isReferral } from "./network";
import { words } from "./plain-text";

export { plainWords } from "./plain-text";

export const LINK_LIMITS = Object.freeze({
  /** The longest, and the usual, time a connection lasts. */
  maxDays: 365,
  /** A request nobody answered lapses after this. */
  waitingDays: 14,
  /** Requests one site may send in 24 hours. */
  asksPerDay: 5,
  /** Requests from other sites waiting at once. */
  waiting: 50,
  /** Listed of what is over: the newest. Live connections and waiting requests are always listed. */
  listedOver: 200,
  /** Actions one side may offer in a connection. */
  actions: 50,
  /** Signed requests taken from one site in a minute. */
  perMinute: 120,
  /** The same from a site this one is not connected with, and from all such sites together: anyone can have a domain and a key. */
  strangerPerMinute: 10,
  strangersPerMinute: 30,
  /** Referrals (network/lead@1) taken from one site in 24 hours. Counted before each is taken, so a few sent at the same moment can go over. */
  referralsPerDay: 200,
});
const DAY_MS = 86_400_000;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;
/** An action as this site has it now. What it leaves out counts as not said. */
type OfferedAction = Pick<AnyAction, "id"> & Partial<Omit<AnyAction, "id" | "dataClasses">> & { dataClasses?: readonly DataClass[] };

const ActionId = z
  .string()
  .max(128)
  .regex(/^[a-z0-9][a-z0-9.-]*$/);
const noRepeats = (ids: readonly string[]) => new Set(ids).size === ids.length;
const Classes = z.array(DataClass).min(1).max(DataClass.options.length).refine(noRepeats, "Name each class of data once.");

/** An action one site offers to another: its id, in that site's words, and the classes of data it handles. */
export const LinkedAction = z.object({ id: ActionId, description: words(600), dataClasses: Classes }).strict();
export type LinkedAction = z.infer<typeof LinkedAction>;
const LinkedActions = z
  .array(LinkedAction)
  .max(LINK_LIMITS.actions)
  .refine((a) => noRepeats(a.map((x) => x.id)), "Name each action once.");

/* What sites send each other. Strict: a field that is not here, such as "on behalf of", is refused. */

/** What a site offers, as it answers another site that asks. */
export const LinkOffer = z.object({ v: z.literal(1), name: words(120).nullable(), actions: LinkedActions }).strict();
export type LinkOffer = z.infer<typeof LinkOffer>;

/** A request to connect, from the site that asks. */
export const LinkRequest = z
  .object({
    v: z.literal(1),
    request: z.string().uuid(),
    name: words(120).nullable(),
    /** What the asking site wants to call on the other. */
    asks: z.array(ActionId).max(LINK_LIMITS.actions).refine(noRepeats, "Name each action once."),
    /** What it lets the other call on it. */
    offers: LinkedActions,
    dataClasses: Classes,
    expiresAt: z.string().datetime(),
  })
  .strict()
  .refine((r) => r.asks.length + r.offers.length > 0, "Ask for an action, or offer one.");
export type LinkRequest = z.infer<typeof LinkRequest>;

/** "We agree to these terms": the hash is of linkTerms(), so an answer to other terms is worth nothing. */
export const LinkApproval = z.object({ v: z.literal(1), request: z.string().uuid(), terms: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type LinkApproval = z.infer<typeof LinkApproval>;

/** "This request, or the connection it became, is over." */
export const LinkEnd = z.object({ v: z.literal(1), request: z.string().uuid() }).strict();
export type LinkEnd = z.infer<typeof LinkEnd>;

/* ---------- a stored connection ---------- */

export interface NewSiteLink {
  /** The other site's domain. */
  peer: string;
  /** Names these exact terms, on both sites. */
  request: string;
  askedBy: "us" | "peer";
  /** What the other site calls itself. */
  peerName: string | null;
  /** Ids of this site's actions the other site may call. */
  scopes: string[];
  /** The other site's actions this site may call, in its words. */
  peerActions: LinkedAction[];
  dataClasses: DataClass[];
  expiresAt: string;
}

export interface SiteLink extends NewSiteLink {
  id: string;
  status: "requested" | "active" | "revoked" | "expired";
  askedAt: string;
  /** Who agreed on this site ("user:<id>"), or "policy:same_organization". */
  approvedBy: string | null;
  approvedAt: string | null;
  endedBy: "us" | "peer" | null;
  endedAt: string | null;
  /** When the other site last took this site's news of it (asked, agreed, ended); null while it has not. */
  toldAt: string | null;
}

export type AskResult = "stored" | "connected" | "they_asked" | "too_many_today" | "too_many_waiting" | "other_terms";

export interface SiteLinkStore {
  /**
   * The list, as listedLinks has it at this time: every live connection, then every waiting request
   * of either side, then what is over, cut to the newest. One read, so nothing is missed between two.
   */
  siteLinks(projectId: string, at: Date): Promise<SiteLink[]>;
  /** The connection with one site, read from storage each time. Never cached: ending one counts at once. */
  siteLink(projectId: string, peer: string): Promise<SiteLink | null>;
  /**
   * Stores a request in place of whatever is over with that site. In one step it refuses: while a
   * connection is live ("connected"); this site's own request while the other's waits
   * ("they_asked"); more requests from a site in 24 hours, or waiting in all, than LINK_LIMITS; and
   * a request id used before for other terms. The same request again is "stored" and changes nothing.
   */
  askForLink(projectId: string, link: NewSiteLink, by: string | null, at: Date): Promise<AskResult>;
  /** Makes a waiting request live, only while it is still this request, asked by this side, and not lapsed. */
  activateLink(
    projectId: string,
    link: { id: string; request: string; askedBy: "us" | "peer" },
    by: string | null,
    at: Date,
  ): Promise<boolean>;
  /** Ends a request or a connection. False when it was over already, or is another request by now. */
  endLink(projectId: string, link: { id: string; request: string }, by: "us" | "peer", at: Date): Promise<boolean>;
  /** Notes that the other site took this site's news of this request. */
  toldLink(projectId: string, link: { id: string; request: string }, at: Date): Promise<void>;
  /** Whether a key that proved a request is the own key of another project of this organization. */
  sameOrganizationKey(projectId: string, keyId: string): Promise<boolean>;
}

type StoredTerms = Pick<NewSiteLink, "askedBy" | "scopes" | "peerActions" | "dataClasses" | "expiresAt">;
/** Whether two stored requests hold the same terms, as linkTerms has them. For the stores: a request id names one set. */
export function sameLinkTerms(a: StoredTerms, b: StoredTerms): boolean {
  const text = (l: StoredTerms) =>
    JSON.stringify([
      l.askedBy,
      [...l.scopes].sort(),
      l.peerActions.map((x) => x.id).sort(),
      [...l.dataClasses].sort(),
      new Date(l.expiresAt).toISOString(),
    ]);
  return text(a) === text(b);
}

/** Where a connection stands now. Computed when read, so nothing has to run for an end date to count. */
export type LinkState = "waiting" | "lapsed" | "connected" | "expired" | "ended";
export function linkState(link: Pick<SiteLink, "status" | "expiresAt" | "askedAt">, now: Date): LinkState {
  if (link.status === "revoked") return "ended";
  // A date that cannot be read is over: comparisons with NaN are false, so ask for what must hold.
  const live = Date.parse(link.expiresAt) > now.getTime();
  if (link.status === "active") return live ? "connected" : "expired";
  if (link.status !== "requested") return "expired";
  return live && Date.parse(link.askedAt) + LINK_LIMITS.waitingDays * DAY_MS > now.getTime() ? "waiting" : "lapsed";
}

/**
 * What an owner's list shows, in its order: live connections, waiting requests, then the newest
 * LINK_LIMITS.listedOver of what is over; the newest first in each. Only what is over is ever cut:
 * anyone can add to it, and nothing they do may hide what an owner has to answer or can end.
 */
export function listedLinks(links: readonly SiteLink[], at: Date): SiteLink[] {
  const newest = (a: SiteLink, b: SiteLink) => (a.askedAt !== b.askedAt ? (a.askedAt < b.askedAt ? 1 : -1) : a.id < b.id ? 1 : -1);
  const live: SiteLink[] = [];
  const waiting: SiteLink[] = [];
  const over: SiteLink[] = [];
  for (const l of links) {
    const state = linkState(l, at);
    (state === "connected" ? live : state === "waiting" ? waiting : over).push(l);
  }
  return [...live.sort(newest), ...waiting.sort(newest), ...over.sort(newest).slice(0, LINK_LIMITS.listedOver)];
}

/** The latest end date a request made at this time may name. A minute more, for clocks that differ. */
export const latestExpiry = (askedAt: Date): number => askedAt.getTime() + LINK_LIMITS.maxDays * DAY_MS + 60_000;

/**
 * The terms both sides agree to, as text to hash: the same whichever side writes it. `asker` and
 * `receiver` are the two domains, so an approval of one request can never pass for another's.
 */
export function linkTerms(t: {
  request: string;
  asker: string;
  receiver: string;
  asks: readonly string[];
  offers: readonly string[];
  dataClasses: readonly string[];
  expiresAt: string;
}): string {
  const sorted = (list: readonly string[]) => [...list].sort();
  return `enid.link.v1\n${JSON.stringify([
    t.request.toLowerCase(),
    t.asker,
    t.receiver,
    sorted(t.asks),
    sorted(t.offers),
    sorted(t.dataClasses),
    new Date(t.expiresAt).toISOString(),
  ])}`;
}

/** Why a connection does not cover a call. "not_allowed_here" is one answer for an action that is not in it and one that does not exist. */
export type LinkRefusal =
  "not_connected" | "not_approved" | "ended" | "expired" | "not_allowed_here" | "data_class_not_allowed" | "consent_missing";

/**
 * "live": the call may read. "referral": it is a typed referral (network.ts), and may store that one
 * record and nothing else (M4-10).
 */
export type LinkCover = { access: "live" | "referral"; linkId: string } | { access: "none"; reason: LinkRefusal; linkId?: string };

/**
 * Whether a connection covers one call by the other site: the value of decide()'s linkAccess.
 * Everything must hold; anything missing is "none".
 */
export function linkCovers(
  link: SiteLink | null,
  call: {
    /** The domain that signed the call. It is never taken from what the call says. */
    peer: string;
    /** The action as this site defines it now, or undefined when it has none by that id. */
    action: OfferedAction | undefined;
    /** The record of consent for the personal data in this call (SPEC §11.5). */
    consentRef?: string;
    now: Date;
  },
): LinkCover {
  if (!link || link.peer !== call.peer) return { access: "none", reason: "not_connected" };
  const none = (reason: LinkRefusal): LinkCover => ({ access: "none", reason, linkId: link.id });
  const state = linkState(link, call.now);
  if (state === "waiting" || state === "lapsed") return none("not_approved");
  if (state !== "connected") return none(state);
  const { action } = call;
  if (!action || action.expose !== "linked" || !link.scopes.includes(action.id)) return none("not_allowed_here");
  // An action that does not say what it handles could handle anything.
  if (!action.dataClasses?.length || !action.dataClasses.every((c) => link.dataClasses.includes(c))) return none("data_class_not_allowed");
  // A person's details cross only as a typed referral with a record of their consent. For any other
  // action with the class the consent would only be claimed by the site that receives the details.
  const referral = isReferral(action);
  if ((referral || action.dataClasses.includes("personal")) && !(referral && call.consentRef)) return none("consent_missing");
  return { access: referral ? "referral" : "live", linkId: link.id };
}

/**
 * Whether a connection lets this site call an action there. The other site decides again; this is so
 * nothing leaves that the owner here did not agree to. `dataClasses` are the classes the call sends or
 * brings back as this site knows them, beside those the other site named.
 */
export function linkReaches(
  link: SiteLink | null,
  call: { peer: string; action: string; dataClasses?: readonly DataClass[]; consentRef?: string; now: Date },
): LinkCover {
  if (!link || link.peer !== call.peer) return { access: "none", reason: "not_connected" };
  const none = (reason: LinkRefusal): LinkCover => ({ access: "none", reason, linkId: link.id });
  const state = linkState(link, call.now);
  if (state === "waiting" || state === "lapsed") return none("not_approved");
  if (state !== "connected") return none(state);
  const action = link.peerActions.find((a) => a.id === call.action);
  if (!action) return none("not_allowed_here");
  const classes = [...action.dataClasses, ...(call.dataClasses ?? [])];
  if (!classes.every((c) => link.dataClasses.includes(c))) return none("data_class_not_allowed");
  if (classes.includes("personal") && !call.consentRef) return none("consent_missing");
  return { access: "live", linkId: link.id };
}
