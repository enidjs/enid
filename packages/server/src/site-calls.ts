/**
 * Asking a connected site for something (BUILD_PLAN M4-10; SPEC §11.5; A4.4, A4.5, A4.7; threats
 * T-15, T-20 to T-23, T-48). Security-critical: change only with tests.
 *
 *   const r = await ctx.sites?.call("table.example", "network/availability@1", { date: "2027-01-08", party: 6 });
 *   if (r?.ok) r.output.times; // ["18:30", "20:00"]
 *
 * - Typed on both sides, so no model takes part and no tokens are spent.
 * - Everything is checked here before it leaves: the connection as it is now, that the action and its
 *   classes of data are in it, decide(), and the format. The other site checks it all again.
 * - A person's details leave only as a referral, with the record of their consent, which is read here
 *   from the stored record and never taken from whoever calls: the email address and phone number
 *   must be the ones in that record, so nobody leaves under someone else's consent. A record that came from another site
 *   is not passed on: that consent was given to someone else.
 * - A site calls for itself only. When another site caused the work, there is nothing to call with.
 * - Whatever the other site answers is its own words: checked against the format, and it taints an
 *   agent's run. Its error text is not repeated.
 * - Nothing is sent twice by itself. When no answer came, the reply says it may have arrived; asking
 *   again with the same key is safe.
 */
import {
  SHARED_FORMATS,
  SharedConsent,
  decide,
  formatOfAction,
  isSharedFormat,
  isSiteDomain,
  linkReaches,
  linkState,
  personFields,
  plainLines,
  plainWords,
  sharedActionId,
  siteDomain,
  type Actor,
  type AuditEvent,
  type CollectionData,
  type ConnectedSites,
  type DataClass,
  type Id,
  type LeadInput,
  type LinkRefusal,
  type RecordStore,
  type SharedFormat,
  type SiteCallOptions,
  type SiteCallProblem,
  type SiteLinkStore,
  type SiteReply,
} from "@enidjs/core";
import { z } from "zod";
import { open, recordContext, type KeyProvider } from "./keys";
import type { DeliveryHandler, DeliveredRecord } from "./outbox";
import { LEAD_PARTS, timeOfOption, type LeadPart } from "./shared-actions";

/** On whose behalf this site asks. It is always this site that asks; this is for the decision, the audit, and the taint. */
export interface SiteCaller {
  actor: Actor;
  /** Whether the run has read untrusted content, as it is at each call. */
  tainted?: () => boolean;
  /** Marks the run as one that read untrusted content: another site's answer is. */
  readTainted?: () => Promise<void>;
  dryRun?: boolean;
}

/** What came of sending one signed message. */
export interface Posted {
  /** Null when no answer came. */
  status: number | null;
  body: unknown;
  /** The message may have reached the other site, though no answer came. */
  left: boolean;
}

export interface SiteCallsDeps {
  projectId: Id;
  /** This site's own proven domain. */
  home: () => string;
  store: Pick<SiteLinkStore, "siteLink" | "siteLinks">;
  /** Where consent is read from. Without it, no referral is sent. */
  records?: Pick<RecordStore, "getRecord">;
  /** Opens that record, to see that the details are the ones the person gave with their consent. */
  keys?: KeyProvider;
  frozen: () => Promise<boolean>;
  audit: (event: AuditEvent) => Promise<void>;
  now: () => Date;
  /** Signs, sends through the egress guard, and records the exchange. */
  post: (
    peer: string,
    path: string,
    body: Record<string, unknown>,
    about: { action: string; linkId: string; consentRef?: string },
  ) => Promise<Posted>;
}

const SYSTEM = { type: "system", id: "system:links" } as const;
const KEY = /^[A-Za-z0-9_.:-]{16,128}$/;
/** Room for the largest input a format allows, with its consent. */
const MAX_INPUT = 60 * 1024;
const Answer = z.object({ v: z.literal(1), output: z.unknown(), replayed: z.boolean() });

/** An address or a number as it is compared: without spaces, and in one case. */
const same = (v: string) => v.replace(/\s+/g, "").toLowerCase();
const wireKey = async (peer: string, action: string, key: string): Promise<string> => {
  const bytes = new TextEncoder().encode(`enid.site-call\n${peer}\n${action}\n${key}`);
  return [...new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
};
const issueText = (e: z.ZodError) =>
  e.issues
    .map((i) => `${i.path.join(".") || "(input)"}: ${i.message}`)
    .join("; ")
    .slice(0, 500);

export function connectedSites(deps: SiteCallsDeps, caller: SiteCaller): ConnectedSites {
  if (caller.actor.type === "app")
    throw new Error("A connection is not passed on: another site's call may not ask a third site for something.");

  /** The consent that goes with a person's details, from the record they come from; or why there is none. */
  async function consentOf(
    options: SiteCallOptions,
    person: LeadInput["person"],
    peer: string,
  ): Promise<{ ok: true; consent: SharedConsent } | { ok: false; error: string }> {
    const none = (error: string) => ({ ok: false as const, error });
    const asked = options.consent;
    if (!asked)
      return none(
        "A person's details need their consent: name the stored record they come from, and the versions of its consent wording that say they may be passed on.",
      );
    const record = deps.records ? await deps.records.getRecord(deps.projectId, asked.record) : null;
    if (!record || record.archivedAt !== null) return none("The record these details come from was not found, or it is archived.");
    if (record.source?.startsWith("site:"))
      return none("These details came from another site, with consent given there. They are not passed on.");
    if (!record.consent) return none("The person gave no consent with this record, so their details stay here.");
    // The box a visitor ticked names one site, and lets their details go to that one only.
    const ticked = "passOn" in asked ? record.consent.passOn?.find((p) => p.site === peer) : undefined;
    if ("passOn" in asked ? !ticked : !asked.versions.includes(record.consent.version))
      return "passOn" in asked
        ? none(`The person did not tick the box to send their details to ${peer}.`)
        : none(`The consent with this record is version "${record.consent.version}", which is not one you named as covering this.`);
    // What the person gave: their address and number, as they wrote them.
    let held: unknown[] = Object.values(record.data);
    if (record.pii) {
      const closed = "The record these details come from cannot be opened here. Check the records key (ENID_RECORDS_KEY).";
      if (!deps.keys) return none(closed);
      try {
        const text = await open(deps.keys, record.pii, recordContext(deps.projectId, record.collection, record.idempotencyKey));
        held = [...held, ...Object.values(JSON.parse(text) as Record<string, unknown>)];
      } catch {
        return none(closed);
      }
    }
    const given = new Set(held.filter((v) => typeof v === "string").map(same));
    if ([person.email, person.phone].some((v) => v !== undefined && !given.has(same(v))))
      return none("The email address or phone number is not the one in that record, so its consent does not cover them.");
    const at = Date.parse(record.consent.acceptedAt);
    const consent = SharedConsent.safeParse({
      ref: record.id,
      text: plainLines((ticked ?? record.consent).text, 2000),
      version: (ticked ?? record.consent).version,
      acceptedAt: Number.isNaN(at) ? record.consent.acceptedAt : new Date(at).toISOString(),
    });
    return consent.success ? { ok: true, consent: consent.data } : none("The consent with this record is not complete.");
  }

  async function ask<O>(
    site: string,
    pick: string | { format: SharedFormat },
    given: unknown,
    output: z.ZodType<O>,
    options: SiteCallOptions,
    format: SharedFormat | null,
  ): Promise<SiteReply<O>> {
    const key = options.key ?? globalThis.crypto.randomUUID();
    if (!KEY.test(key)) throw new Error("key must be 16 to 128 letters, digits, and _.:- (a delivery's idempotencyKey, for one).");
    const peer = siteDomain(site.trim()) ?? site.trim().toLowerCase();
    const no = (reason: SiteCallProblem, error: string, mayHaveArrived = false): SiteReply<O> => ({
      ok: false,
      site: peer.slice(0, 253),
      reason,
      mayHaveArrived,
      error,
    });
    // Every question is in the audit log, those that never leave too. What was typed wrongly is not repeated there.
    const audit = (decision: "allow" | "deny", reason: string, target: string) =>
      deps.audit({
        at: deps.now().toISOString(),
        projectId: deps.projectId,
        actor: caller.actor,
        action: "site.call",
        target: target.slice(0, 200),
        decision,
        reason,
        callKey: key,
      });
    const stop = async (reason: SiteCallProblem, error: string, target: string): Promise<SiteReply<O>> => {
      await audit("deny", reason, target);
      return no(reason, error);
    };
    if (!isSiteDomain(peer) || peer === deps.home()) {
      await audit("deny", "not_a_site", "-");
      return no("not_connected", "Name the other site by its address, such as table.example.");
    }
    const link = await deps.store.siteLink(deps.projectId, peer);

    // Which of its actions: the one that is named, or the only one of this format.
    let action: string;
    if (typeof pick === "string") action = pick;
    else {
      const plain = sharedActionId(pick.format);
      const fit = (link?.peerActions ?? []).map((a) => a.id).filter((id) => formatOfAction(id) === pick.format);
      if (fit.length > 1 && !fit.includes(plain))
        return stop(
          "not_allowed",
          `${peer} offers several of these: ${fit.join(", ")}. Name one, as { format: "${pick.format}", action: "${fit[0]}" }.`,
          peer,
        );
      action = fit.includes(plain) ? plain : (fit[0] ?? plain);
    }

    const classes: readonly DataClass[] = format ? SHARED_FORMATS[format].dataClasses : [];
    const input = format ? SHARED_FORMATS[format].input.safeParse(given) : z.record(z.string(), z.unknown()).safeParse(given);
    if (!input.success) return stop("bad_input", `Nothing was sent: this is not in the expected form. ${issueText(input.error)}`, peer);
    if (JSON.stringify(input.data).length > MAX_INPUT) return stop("bad_input", "Nothing was sent: this is too long.", peer);
    const consent = classes.includes("personal") ? await consentOf(options, (input.data as LeadInput).person, peer) : null;
    const ref = consent?.ok ? consent.consent.ref : undefined;
    const cover = linkReaches(link, { peer, action, dataClasses: classes, now: deps.now(), ...(ref ? { consentRef: ref } : {}) });

    const d = decide({
      actor: SYSTEM,
      granted: [],
      // Sending words out is net.fetch, which a tainted run may not do. A question whose input holds
      // no words is a read, as a connector's is (T-48).
      capability: format === "network/availability@1" ? "backend.read" : "net.fetch",
      connectorFreeText: format !== "network/availability@1",
      tainted: caller.tainted?.() ?? false,
      projectFrozen: await deps.frozen(),
    });
    const refusal = cover.access === "none" ? `no_live_link:${cover.reason}` : d.decision === "allow" ? null : d.reason;
    await audit(refusal === null ? "allow" : "deny", refusal ?? (caller.dryRun ? "dry_run" : d.reason), `${peer}/${action}`);
    if (cover.access === "none") {
      const [reason, error] = refused(peer, cover.reason);
      return no(reason, reason === "consent_missing" && consent && !consent.ok ? consent.error : error);
    }
    if (refusal !== null)
      return no(
        refusal.startsWith("tainted") ? "tainted" : "not_allowed",
        `This run read untrusted text, so it may not send words to ${peer}. A person, or a run that has not read any, can.`,
      );
    if (caller.dryRun) return no("dry_run", `A dry run sends nothing. This would have asked ${peer}.`);

    // The key's hash, so that no word leaves in a key. The same call has the same one, however often it is sent.
    const body = { v: 1, key: await wireKey(peer, action, key), input: input.data, ...(consent?.ok ? { consent: consent.consent } : {}) };
    const sent = await deps.post(peer, `actions/${action}`, body, {
      action,
      linkId: cover.linkId,
      ...(ref ? { consentRef: ref } : {}),
    });
    if (sent.status === null)
      return no(
        "no_answer",
        sent.left
          ? `${peer} did not answer, and it is not known whether it got this. Ask again with the same key, or ask its owner.`
          : `${peer} could not be reached, so nothing was sent. Try again later.`,
        sent.left,
      );
    // From here on this run has another site's words.
    await caller.readTainted?.();
    if (sent.status !== 200) {
      // 409: an earlier call with this key still runs there. 5xx: it stopped partway.
      const unsure = sent.status === 409 || sent.status >= 500;
      return unsure
        ? no("no_answer", `${peer} could not finish this (${sent.status}). Ask again later with the same key.`, true)
        : no("refused", `${peer} did not take this (${sent.status}). Its owner may have changed what it accepts.`);
    }
    const answer = Answer.safeParse(sent.body);
    const checked = answer.success ? output.safeParse(answer.data.output) : null;
    if (!answer.success || !checked?.success)
      return no("bad_answer", `${peer} answered with something this site does not understand.`, true);
    return { ok: true, site: peer, output: checked.data, replayed: answer.data.replayed };
  }

  return {
    async list() {
      const at = deps.now();
      return (await deps.store.siteLinks(deps.projectId, at))
        .filter((l) => linkState(l, at) === "connected")
        .map((l) => ({ connection: l.id, site: l.peer, actions: l.peerActions.map((a) => ({ id: a.id, format: formatOfAction(a.id) })) }));
    },

    async call(site, what, input, options = {}) {
      const format = typeof what === "string" ? what : what.format;
      if (!isSharedFormat(format)) throw new Error(`Use one of the shared formats: ${Object.keys(SHARED_FORMATS).join(", ")}.`);
      if (typeof what !== "string" && formatOfAction(what.action) !== format)
        throw new Error(`"${what.action}" is not an action of the format ${format}. Its id starts with ${sharedActionId(format)}.`);
      const pick = typeof what === "string" ? { format } : what.action;
      return ask(site, pick, input, SHARED_FORMATS[format].output as unknown as z.ZodType<never>, options, format);
    },

    async use(site, action, input, options) {
      const format = formatOfAction(action);
      if (format) throw new Error(`"${action}" is in the shared format ${format}. Use call("${site}", { format, action }, ...).`);
      return ask(site, action, input, options.output, options.key === undefined ? {} : { key: options.key }, null);
    },
  };
}

function refused(peer: string, why: LinkRefusal): [SiteCallProblem, string] {
  if (why === "consent_missing")
    return ["consent_missing", "A person's details are sent only as a referral, with a record of their consent."];
  if (why === "not_allowed_here")
    return ["not_allowed", `The connection with ${peer} does not include this. End it and ask again to choose something else.`];
  if (why === "data_class_not_allowed")
    return ["not_allowed", `The connection with ${peer} does not cover this kind of information. End it and ask again to include it.`];
  const how = {
    not_connected: "is not connected with",
    not_approved: "is not connected yet with",
    ended: "is no longer connected with",
    expired: "is no longer connected with",
  }[why];
  return ["not_connected", `This site ${how} ${peer}. An owner connects them at /_enid/connected-sites.`];
}

/* ------------------------------------------------------------------------------------------ */
/* Passing a customer on, as a delivery                                                       */
/* ------------------------------------------------------------------------------------------ */

/**
 * A delivery that passes each record's person on to a connected site, when they agreed to it:
 *
 *   deliveries: {
 *     "send-to-courier": {
 *       collections: ["order"],
 *       deliver: referTo({
 *         site: "courier.example",
 *         consentVersions: ["share-2026-12"],
 *         fields: { name: "name", email: "email", date: "day" },
 *       }),
 *     },
 *   }
 *
 * Someone who did not agree is not passed on, and that is not an error. Anything else that keeps the
 * other site from taking it is: the delivery is tried again later with the same key, so the other
 * site stores it once, and an operator sees it if it never works.
 */
export function referTo(to: {
  site: string;
  /** The versions of the form's consent wording that say the details may be passed on. */
  consentVersions: readonly string[];
  /** Which of the other site's referral actions, when it offers several. */
  action?: string;
  /** What to send, and the field of the record it is in: { name: "name", email: "email", date: "day" }. Nothing else is sent. */
  fields?: Partial<Record<LeadPart, string>>;
  /** Instead of fields, to work out what to send. Null sends nothing. */
  lead?: (record: DeliveredRecord) => LeadInput | null;
}): DeliveryHandler {
  if ((to.fields === undefined) === (to.lead === undefined))
    throw new Error("referTo needs either fields (which field holds the name, and so on) or lead (a function), and not both.");
  return async ({ record, idempotencyKey, sites }) => {
    if (!record) return;
    const agreed = record.consent !== null && to.consentVersions.includes(record.consent.version);
    // What another site passed on stays here, and its deliveries have no connections anyway.
    if (!agreed || record.source?.startsWith("site:")) return;
    if (!sites) throw new Error("This app has no connections, so nothing can be passed on. Connect the sites at /_enid/connected-sites.");
    const lead = to.lead ? to.lead(record) : leadOf(record, to.fields ?? {});
    if (!lead) return;
    const format = "network/lead@1" as const;
    const r = await sites.call(to.site, to.action ? { format, action: to.action } : format, lead, {
      key: idempotencyKey,
      consent: { record: record.id, versions: to.consentVersions },
    });
    if (!r.ok) throw new Error(r.error);
    if (!r.output.received) throw new Error(`${r.site} could not take this: someone else has that time.`);
  };
}

/** The job a record gets for each connected site its person ticked. Its payload names the site. */
export const PASS_ON_JOB = "enid.pass_on";

/**
 * Delivers PASS_ON_JOB: the person goes to the site they ticked, and what else they wrote goes along
 * as a message. A day and a time are words there too: they booked them here, and must not hold a
 * place on the other site as well.
 */
export function passOnDelivery(collectionOf: (name: string) => Promise<CollectionData | null>): DeliveryHandler {
  return async ({ job, record, idempotencyKey, sites }) => {
    const site = job.payload.site;
    if (!record || !site || !record.consent?.passOn?.some((p) => p.site === site)) return;
    if (!sites) throw new Error("This app has no connections, so nothing can be passed on. Connect the sites at /_enid/connected-sites.");
    const collection = await collectionOf(record.collection);
    if (!collection) throw new Error(`The collection "${record.collection}" is not published any more, so its records cannot be read.`);
    const r = await sites.call(site, "network/lead@1", leadInWords(record, collection), {
      key: idempotencyKey,
      consent: { record: record.id, passOn: true },
    });
    if (!r.ok) throw new Error(r.error);
    if (!r.output.received) throw new Error(`${r.site} could not take this.`);
  };
}

/** Room for a message in what most sites keep (their own field may hold less than the format does). */
const MAX_MESSAGE = 1500;
function leadInWords(record: DeliveredRecord, collection: CollectionData): LeadInput {
  const at = personFields(collection);
  const value = (name: string | undefined) => (name !== undefined && Object.hasOwn(record.fields, name) ? record.fields[name] : undefined);
  // An email address reaches every site that takes customers; a phone number stands in when there is none.
  const reach = value(at.email) ? at.email : at.phone;
  const rest: string[] = [];
  for (const [name, spec] of Object.entries(collection.fields)) {
    const v = value(name);
    // What the visitor did not write is not theirs to send.
    if (v === undefined || v === "" || name === at.name || name === reach || name === at.message) continue;
    if (spec.setBy === "staff" || spec.type === "reference") continue;
    const said =
      spec.type === "enum" ? (spec.options.find((o) => o.value === v)?.label ?? v) : typeof v === "boolean" ? (v ? "yes" : "no") : v;
    // "How many of you?" already ends as a question does.
    rest.push(`${spec.label}${/[?:!.]$/.test(spec.label) ? "" : ":"} ${said}`);
  }
  const words = value(at.message);
  const message = plainLines([...rest, ...(words ? ["", String(words)] : [])].join("\n"), MAX_MESSAGE);
  return {
    person: {
      name: plainWords(String(value(at.name) ?? ""), 200),
      ...(reach === at.email ? { email: String(value(reach) ?? "") } : { phone: String(value(reach) ?? "") }),
    },
    ...(message ? { message } : {}),
  };
}

/** A referral from a record's own fields. The format checks it before anything is sent. */
function leadOf(record: DeliveredRecord, fields: Partial<Record<LeadPart, string>>): LeadInput {
  const out: Record<string, unknown> = {};
  const person: Record<string, unknown> = {};
  for (const part of LEAD_PARTS) {
    const name = fields[part];
    const value = name !== undefined && Object.hasOwn(record.fields, name) ? record.fields[name] : undefined;
    if (value === undefined || value === "") continue;
    const at = part === "name" || part === "email" || part === "phone" ? person : out;
    at[part] =
      part === "party" ? Number(value) : part === "time" ? (timeOfOption({ value: String(value), label: String(value) }) ?? value) : value;
  }
  return { person, ...out } as LeadInput;
}
