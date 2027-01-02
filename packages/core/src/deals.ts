/**
 * Deals between two sites: the three messages, and the rules of a deal (SPEC §11.5; threats T-15,
 * T-22, T-23, T-66). Pure. Security-critical: change only with tests.
 *
 *   request   one business says what it needs                          network/request@1
 *   offer     another answers with a price and a time, or a no         network/offer@1
 *   deal      a yes to exactly that offer, and what happens after it   network/deal@1
 *
 * - These are the formats and nothing else. No site sends or takes them yet: they are not in
 *   SHARED_FORMATS, so an action cannot use them and decide() has nothing to allow.
 * - A yes is a signature over the whole deal: both sites, the request and the offer, word for word
 *   (dealText). Change a price or a word, and it is another deal that nobody said yes to.
 * - Where a deal stands is worked out from the signed steps (dealState), never told by the other
 *   site. Steps may cross on their way: both sites still end in the same place.
 * - A site sends its steps in the order it took them, and each until the other has recorded it.
 * - The words in them are the other business's. They are shown to a person, and decide nothing.
 * - A format is never changed once released: another version is another format.
 */
import { z } from "zod";
import { withoutContacts } from "./digest";
import { lines, words } from "./plain-text";
import { isSiteDomain, SitePublicJwk } from "./site-keys";

/* ---------- parts ---------- */

/** One spelling only. A schema here never rewrites what it reads: the words that were signed are the words kept. */
const Id = z.uuid().refine((s) => s === s.toLowerCase(), "Write the id in lowercase.");
const Day = z.iso.date("Give a day as YYYY-MM-DD.");
const TimeOfDay = z.iso.time({ precision: -1, error: "Give a time as HH:MM, such as 18:30." });
/** A moment in whole seconds, with its offset: two sites may be in different time zones. */
const Moment = z.iso
  .datetime({ offset: true, precision: 0, error: "Give a moment with its offset, such as 2027-01-08T09:00:00-05:00." })
  .refine((s) => !/[+-]00:00$/.test(s), "Write Z for an offset of zero.");
const Minutes = z
  .number()
  .int()
  .min(1)
  .max(60 * 24 * 31);

/** The whole price of the job, as a person writes it: "180" or "180.50". Never cents, which a reader takes for the price. */
export const DealPrice = z
  .object({
    amount: z
      .string()
      .regex(/^(?:0|[1-9]\d{0,8})(?:\.(?!00)\d{2})?$/, 'Write the amount as "180" or "180.50".')
      .refine((s) => Number(s) > 0, 'A job that costs nothing has the price "free".'),
    currency: z.string().regex(/^[A-Z]{3}$/, 'Give the currency as its three letters, such as "USD".'),
    taxIncluded: z.boolean(),
  })
  .strict();
export type DealPrice = z.infer<typeof DealPrice>;

/* ---------- request ---------- */

export const DealRequest = z
  .object({
    /** Made by the site that asks. Sent again with the same id, it is the same request. */
    id: Id,
    /** What is needed, in a few words: "An electrician for two hours". */
    what: words(200),
    details: lines(2000).optional(),
    /** The days that suit, first and last, and from what time where the job is. */
    when: z
      .object({ from: Day, to: Day, time: TimeOfDay.optional(), minutes: Minutes.optional() })
      .strict()
      .refine((w) => w.from <= w.to, "The first day must not be after the last day.")
      .optional(),
    /** A town or a part of one. Never a street address. */
    area: words(120).optional(),
    /** Offers are compared when this has passed, so the fastest one has no advantage. */
    answerBy: Moment,
  })
  .strict();
export type DealRequest = z.infer<typeof DealRequest>;
/** "id_used": the id came before with other words in it. */
export const DealRequestAnswer = z.discriminatedUnion("received", [
  z.object({ received: z.literal(true) }).strict(),
  z.object({ received: z.literal(false), reason: z.enum(["too_late", "too_far_ahead", "contact_details", "id_used"]) }).strict(),
]);
export type DealRequestAnswer = z.infer<typeof DealRequestAnswer>;

/* ---------- offer ---------- */

/** One price at one time. For a choice of times, send an offer for each. It stands until openUntil. */
export const DealOffer = z
  .object({
    id: Id,
    /** The id of the request it answers. */
    request: Id,
    price: z.union([DealPrice, z.literal("free")]),
    starts: Moment,
    minutes: Minutes.optional(),
    /** What is and is not included, in plain words. */
    terms: lines(4000).optional(),
    openUntil: Moment,
  })
  .strict();
export type DealOffer = z.infer<typeof DealOffer>;

/* ---------- the deal ---------- */

export const DEAL_STEPS = ["offer", "accept", "agree", "decline", "done", "cancel", "dispute", "settle"] as const;
export type DealStepName = (typeof DEAL_STEPS)[number];
/** Who took a step: the site that asked, or the one that made the offer. Known from who signed the message, never read from it. */
export type DealSide = "asker" | "maker";

/** SHA-256 of dealText, in hex. It names the deal. */
const DealId = z.string().regex(/^[0-9a-f]{64}$/);
/** An Ed25519 signature of stepText: 64 bytes in base64url, in the one way that encodes them. */
const Signature = z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);

const signedStep = <S extends DealStepName>(steps: readonly [S, ...S[]]) =>
  z.object({ deal: DealId, step: z.enum(steps), at: Moment, key: SitePublicJwk.shape.kid, signature: Signature }).strict();

/** One step as a site signs it, and as both keep it. */
export const DealStep = signedStep(DEAL_STEPS);
export type DealStep = z.infer<typeof DealStep>;

export const DealOfferInput = z
  .object({
    /** The id of the request it answers. */
    request: Id,
    /** null: no, thank you. */
    offer: z
      .object({ offer: DealOffer, signed: signedStep(["offer"]) })
      .strict()
      .nullable(),
  })
  .strict()
  .refine((m) => m.offer === null || m.offer.offer.request === m.request, "The offer is for another request.");
export type DealOfferInput = z.infer<typeof DealOfferInput>;
export const DealOfferAnswer = z.discriminatedUnion("received", [
  z.object({ received: z.literal(true) }).strict(),
  z
    .object({
      received: z.literal(false),
      reason: z.enum(["unknown_request", "too_late", "too_far_ahead", "contact_details", "id_used", "bad_signature"]),
    })
    .strict(),
]);
export type DealOfferAnswer = z.infer<typeof DealOfferAnswer>;

/** The offer step goes with the offer. agree is the answer to accept, and is sent by itself when that answer was lost. */
export const DealStepInput = signedStep(["accept", "agree", "decline", "done", "cancel", "dispute", "settle"]);
export type DealStepInput = z.infer<typeof DealStepInput>;
/** `reply` answers accept: the maker's agree, or its decline when the offer had run out or the time is gone. */
export const DealStepAnswer = z.discriminatedUnion("recorded", [
  z.object({ recorded: z.literal(true), reply: signedStep(["agree", "decline"]).optional() }).strict(),
  z.object({ recorded: z.literal(false), reason: z.enum(["unknown_deal", "not_now", "bad_signature"]) }).strict(),
]);
export type DealStepAnswer = z.infer<typeof DealStepAnswer>;

/** The three formats by name, as SHARED_FORMATS will hold them once a site can send and take them. */
export const DEAL_FORMATS = Object.freeze({
  "network/request@1": Object.freeze({ input: DealRequest, output: DealRequestAnswer }),
  "network/offer@1": Object.freeze({ input: DealOfferInput, output: DealOfferAnswer }),
  "network/deal@1": Object.freeze({ input: DealStepInput, output: DealStepAnswer }),
});

/* ---------- what is signed ---------- */

/** What a deal is about. */
export const DealTerms = z
  .object({
    asker: z.string().refine(isSiteDomain, "Name the site by its domain, such as plumber.example."),
    maker: z.string().refine(isSiteDomain, "Name the site by its domain, such as electrician.example."),
    request: DealRequest,
    offer: DealOffer,
  })
  .strict()
  .refine((d) => d.asker !== d.maker, "A site cannot make a deal with itself.")
  .refine((d) => d.offer.request === d.request.id, "The offer is for another request.");
export type DealTerms = z.infer<typeof DealTerms>;

/** JSON in one way only (RFC 8785, for the strings, whole numbers and booleans used here): members sorted, no spaces. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const members = Object.entries(value).filter(([, v]) => v !== undefined);
  return `{${members
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(",")}}`;
}

/** The deal, word for word, in the one form both sites get. Its SHA-256 names the deal. Throws on what is not a deal. */
export const dealText = (deal: DealTerms): string => canonical({ type: "enid/deal-terms@1", ...DealTerms.parse(deal) });

/** What a site signs for one step. It names the side and the step, so one signature never passes for another. */
export const stepText = (s: { deal: string; side: DealSide; step: DealStepName; at: string }): string =>
  canonical({
    type: "enid/deal-step@1",
    deal: DealId.parse(s.deal),
    side: z.enum(["asker", "maker"]).parse(s.side),
    step: z.enum(DEAL_STEPS).parse(s.step),
    at: Moment.parse(s.at),
  });

/* ---------- what may be sent and taken ---------- */

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEAL_LIMITS = Object.freeze({
  /** How far ahead a request may ask for answers, and an offer may stay open. */
  openDays: 90,
  /** How far ahead a job may start. */
  startDays: 366,
  /** How far two sites' clocks may differ. */
  clockSkewMs: 60_000,
});

export interface DealProblem {
  reason: "too_late" | "too_far_ahead" | "contact_details" | "not_now";
  error: string;
}
const problem = (reason: DealProblem["reason"], error: string): DealProblem => ({ reason, error });

const DATES = /(?<!\d)(?:\d{4}-(?:0\d|1[0-2])-[0-3]\d|[0-3]?\d[/.][0-3]?\d[/.](?:19|20)\d{2})(?!\d)/g;
const TIMES = /(?<![\d.:])(?:[01]?\d|2[0-3])[.:][0-5]\d(?!\d|[.:]\d)/g;
/**
 * A customer's details never travel in a request or an offer: they cross later, to the business that
 * was chosen, with that person's consent (network/lead@1). This finds what looks like an email address
 * or a phone number. A name, a street, or a number spelled in an unusual way is not found, so the site
 * that sends must leave them out. It is a guess that may get better, so it is not part of the format:
 * a deal that was signed stays readable whatever this says.
 */
function contactProblem(...texts: (string | undefined)[]): DealProblem | null {
  const found = texts.some((text) => {
    const plain = (text ?? "")
      .normalize("NFKC")
      .replace(DATES, "day")
      .replace(TIMES, "time")
      .replace(/[\u2010-\u2015\u2212/]/g, "-")
      .replace(/:/g, " ");
    return withoutContacts(plain) !== plain;
  });
  return found
    ? problem(
        "contact_details",
        "Leave out email addresses and phone numbers: a customer's details are passed on after the deal. A long number can look like a phone number, so leave that out too.",
      )
    : null;
}

/** Why a request cannot be sent or taken now, or null. */
export function requestProblem(r: DealRequest, now: Date): DealProblem | null {
  const by = Date.parse(r.answerBy);
  if (by <= now.getTime())
    return problem("too_late", "The time to answer this request has passed. Send a new request with a later answerBy.");
  if (by > now.getTime() + DEAL_LIMITS.openDays * DAY_MS)
    return problem("too_far_ahead", `Set answerBy at most ${DEAL_LIMITS.openDays} days ahead.`);
  return contactProblem(r.what, r.details, r.area);
}

/** Why an offer cannot be sent or taken now, or null. */
export function offerProblem(r: DealRequest, o: DealOffer, now: Date): DealProblem | null {
  const open = Date.parse(o.openUntil);
  const starts = Date.parse(o.starts);
  if (Date.parse(r.answerBy) <= now.getTime()) return problem("too_late", "The time to answer this request has passed.");
  if (open <= Date.parse(r.answerBy))
    return problem("too_late", "The offer runs out before offers are compared. Set openUntil later than the request's answerBy.");
  if (open > starts) return problem("too_late", "The offer stays open after the job starts. Set openUntil no later than starts.");
  if (open > now.getTime() + DEAL_LIMITS.openDays * DAY_MS)
    return problem("too_far_ahead", `Set openUntil at most ${DEAL_LIMITS.openDays} days ahead.`);
  if (starts > now.getTime() + DEAL_LIMITS.startDays * DAY_MS)
    return problem("too_far_ahead", `Set starts at most ${DEAL_LIMITS.startDays} days ahead.`);
  return contactProblem(o.terms);
}

/**
 * Whether an offer may still be said yes to. The asker checks it before accept. The maker checks it
 * again when accept arrives, by its own clock, and answers decline when it is too late.
 */
export const offerIsOpen = (o: DealOffer, now: Date, side: DealSide): boolean =>
  now.getTime() < Date.parse(o.openUntil) + (side === "maker" ? DEAL_LIMITS.clockSkewMs : 0);

/* ---------- where a deal stands ---------- */

export type DealState =
  /** The offer stands. */
  | "offered"
  /** The asker said yes, and the maker has not confirmed it yet. Nothing is agreed. */
  | "accepted"
  | "agreed"
  /** Both said the job is done. */
  | "done"
  /** No deal was made. */
  | "closed"
  /** Either side called an agreed job off, or the asker took its yes back before it was confirmed. */
  | "cancelled"
  /** One side says something is wrong, or one says done and the other called it off. People sort it out. */
  | "disputed"
  /** Both said the dispute is over. */
  | "settled";

/** A step whose signature was checked, and which side's it is. */
export interface TakenStep {
  side: DealSide;
  step: DealStepName;
}

/**
 * Where a deal stands after these steps, in whatever order they came. A dispute outweighs a
 * cancellation, so nobody ends one by calling the job off, nor calls off a job the other says is done.
 */
export function dealState(steps: readonly TakenStep[]): DealState {
  const by = (side: DealSide, step: DealStepName) => steps.some((s) => s.side === side && s.step === step);
  const any = (step: DealStepName) => by("asker", step) || by("maker", step);
  const both = (step: DealStepName) => by("asker", step) && by("maker", step);
  if (any("decline")) return "closed";
  if (!by("asker", "accept")) return "offered";
  if (both("settle")) return "settled";
  if (any("dispute") || (any("done") && any("cancel"))) return "disputed";
  if (any("cancel")) return "cancelled";
  if (!by("maker", "agree")) return "accepted";
  return both("done") ? "done" : "agreed";
}

/**
 * Why a side may not take this step after the ones taken, or null. The same rule holds for a step of
 * one's own and for one that arrives. "repeated": it was taken before, so nothing changes. A second
 * yes never makes a second deal.
 *
 * It looks at what the same side said before, and at what the step answers. It never refuses a step for
 * what the other side has said since: that news may still have been on its way.
 */
export function stepProblem(taken: readonly TakenStep[], next: TakenStep): DealProblem | "repeated" | null {
  const { side, step } = next;
  const has = (s: DealSide, ...names: DealStepName[]) => taken.some((t) => t.side === s && names.includes(t.step));
  if (has(side, step)) return "repeated";
  const no = (error: string) => problem("not_now", error);
  const agreed = has("maker", "agree");
  switch (step) {
    case "offer":
      return side === "maker" && taken.length === 0 ? null : no("Only the site that makes the offer sends it, and it comes first.");
    case "accept":
      if (side !== "asker") return no("Only the site that asked can accept an offer.");
      if (!has("maker", "offer")) return no("There is no offer to accept.");
      return has("asker", "decline") ? no("This offer was declined. Send a new request.") : null;
    case "agree":
      if (side !== "maker") return no("Only the site that made the offer can confirm the deal.");
      if (!has("asker", "accept")) return no("The offer has not been accepted yet.");
      return has("maker", "decline") ? no("This deal was declined. Send a new offer.") : null;
    case "decline":
      // The asker turns an offer down. The maker turns down a yes that came too late.
      if (side === "asker")
        return has("maker", "offer") && !has("asker", "accept") ? null : no("An accepted offer is not declined. Cancel the deal instead.");
      return has("asker", "accept") && !agreed ? null : no("A deal that is agreed is not declined. Cancel it instead.");
    case "done":
    case "cancel":
    case "dispute":
      if (has(side, "done", "cancel", "dispute", "settle")) return no("This side already said how the job ended.");
      if (step === "cancel" && side === "asker" && has("asker", "accept")) return null;
      return agreed ? null : no("Nothing has been agreed yet.");
    case "settle":
      // One settle from each side closes everything there was between them.
      return dealState(taken) === "disputed" ? null : no("There is no dispute to settle.");
  }
}
