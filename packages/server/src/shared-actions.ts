/**
 * The two shared formats, ready made over a site's own collections (BUILD_PLAN M4-10; A4.4, A4.7;
 * threats T-14, T-15, T-22, T-23): an owner names a collection, and connected sites can pass customers
 * on to it, or ask which times are free in it. No code is written for either.
 *
 *   createEnidApp({ links: { referrals: { collection: "booking" }, availability: { collection: "booking" } } })
 *
 * - Both are off until the app names a collection, and then only what both owners approve is open.
 * - A referral is stored like a form's submission: the live collection's own checks, personal fields
 *   sealed with the records key, the consent with its wording, and the collection's deliveries, once
 *   per key however often it is sent. Nothing of what is stored goes back.
 * - Availability gives times and nothing else: never who has the others.
 * - Whatever cannot be answered from what the site holds is refused with what to change, never guessed.
 */
import {
  buildForms,
  heldValues,
  isPersonal,
  isRecordTaken,
  isTestimonialCollection,
  parseAnswer,
  sharedAction,
  startingValues,
  type ActionDef,
  type CollectionData,
  type FieldSpec,
  type FieldValue,
  type GraphScanner,
  type Id,
  type LeadInput,
  type RecordStore,
  type Sealed,
  type StorageAdapter,
} from "@enidjs/core";
import { ActionError } from "./actions";
import { KeyError, recordContext, seal, type KeyProvider } from "./keys";

/** What a referral can carry, each to a field of the collection. By default the field has the same name. */
export const LEAD_PARTS = ["name", "email", "phone", "interest", "message", "date", "time", "party"] as const;
export type LeadPart = (typeof LEAD_PARTS)[number];

export interface ReferralsConfig {
  /** The collection a referral is stored in, as a form's submission is. */
  collection: string;
  /** For parts whose field has another name: { phone: "mobile", date: "day" }. */
  fields?: Partial<Record<LeadPart, string>>;
}
export interface AvailabilityConfig {
  /** A collection that holds one record for each day and time: its oneFor names a date field and a field with the times as options. */
  collection: string;
  /** The largest party any free time takes. Without it, a question that names a party is refused. */
  largestParty?: number;
}

export interface SharedActionDeps {
  projectId: Id;
  /** The environment whose published collections count. */
  environment: string;
  storage: Pick<StorageAdapter, "getPublishedVersion"> & GraphScanner;
  records: Pick<RecordStore, "insertRecord" | "listRecords">;
  keys: KeyProvider;
  /** The delivery jobs each record of a collection gets, by kind. */
  jobsFor?: (collection: string) => readonly string[];
  now?: () => Date;
}

const DAY_MS = 86_400_000;
const hex = async (text: string): Promise<string> => {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};
const notSetUp = (what: string) => new ActionError(503, `This site does not take ${what} at the moment. Its owner has to set it up.`);

/** The collection as it is published now, or null. */
async function collectionNow(deps: SharedActionDeps, name: string): Promise<CollectionData | null> {
  const version = await deps.storage.getPublishedVersion(deps.projectId, deps.environment);
  if (!version) return null;
  const nodes = await deps.storage.listNodes(deps.projectId, version, ["collection"]);
  return buildForms(nodes).collections.get(name)?.data ?? null;
}

/** The time an option stands for, as HH:MM: from its label ("18:30", "6:30 pm") or its value ("18-30", "1830"). Null when it is neither. */
export function timeOfOption(option: { value: string; label: string }): string | null {
  const time = (hours: number, minutes: number) =>
    hours <= 23 && minutes <= 59 ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}` : null;
  const label = option.label.trim().toLowerCase();
  const twelve = /^(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m\.?$/.exec(label);
  if (twelve) {
    const h = Number(twelve[1]);
    return h >= 1 && h <= 12 ? time((h % 12) + (twelve[3] === "p" ? 12 : 0), Number(twelve[2] ?? 0)) : null;
  }
  const clock = /^(\d{1,2})[:.](\d{2})$/.exec(label) ?? /^(\d{2})-?(\d{2})$/.exec(option.value);
  return clock ? time(Number(clock[1]), Number(clock[2])) : null;
}

/** The fields of a collection a referral's parts go to, or why it cannot take any. */
function place(collection: CollectionData, map: Partial<Record<LeadPart, string>>) {
  const at = (part: LeadPart): { name: string; spec: FieldSpec } | null => {
    const name = map[part] ?? part;
    const spec = Object.hasOwn(collection.fields, name) ? collection.fields[name] : undefined;
    // What only staff set, and what nobody asks for any more, no other site sets either.
    return spec && !spec.deprecated && spec.setBy !== "staff" ? { name, spec } : null;
  };
  // A person's details are sealed here or not taken at all, whatever the collection's author marked.
  const sealed = (["name", "email", "phone", "message"] as const).every((p) => {
    const f = at(p);
    return !f || isPersonal(f.spec);
  });
  const reachable = at("name") !== null && (at("email") !== null || at("phone") !== null);
  return { at, ok: sealed && reachable && !isTestimonialCollection(collection) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;

/** Takes a typed referral: one record in the collection its owner chose. */
export function referralAction(deps: SharedActionDeps, config: ReferralsConfig): AnyAction {
  const now = deps.now ?? (() => new Date());
  return sharedAction("network/lead@1", {
    run: async ({ input, ctx }) => {
      const { consent } = ctx;
      // Only a connected site's call with consent gets here with one (actions.ts); nobody else refers.
      if (ctx.actor.type !== "app" || !consent)
        throw new ActionError(403, "Only a connected site passes a customer on, with their consent.");
      const collection = await collectionNow(deps, config.collection);
      const to = collection ? place(collection, config.fields ?? {}) : null;
      if (!collection || !to?.ok) throw notSetUp("referrals");

      const data: Record<string, FieldValue> = startingValues(collection);
      const personal: Record<string, FieldValue> = {};
      for (const [part, value] of parts(input)) {
        const field = to.at(part);
        // Said, not dropped: whoever sent it would think it arrived.
        if (!field) throw new ActionError(422, `This site has no place for "${part}". Send the referral without it. Nothing was stored.`);
        const { name, spec } = field;
        const answer =
          part === "time" && spec.type === "enum"
            ? (spec.options.find((o) => timeOfOption(o) === value)?.value ?? String(value))
            : String(value);
        const r = parseAnswer(spec, answer, now());
        if (!r.ok || r.value === undefined)
          throw new ActionError(422, `This site cannot take this "${part}": ${r.ok ? "it is empty." : r.error} Nothing was stored.`);
        (isPersonal(spec) ? personal : data)[name] = r.value;
      }

      // The sender's key, for that sender alone: sent again, tomorrow too, it is the same record.
      const idempotencyKey = await hex(`enid.referral\n${ctx.actor.id}\n${ctx.idempotencyKey}`);
      let pii: Sealed;
      try {
        pii = await seal(deps.keys, JSON.stringify(personal), recordContext(deps.projectId, collection.name, idempotencyKey));
      } catch (e) {
        if (e instanceof KeyError) throw notSetUp("referrals");
        throw e;
      }
      try {
        await deps.records.insertRecord({
          projectId: deps.projectId,
          collection: collection.name,
          data,
          pii,
          consent: { text: consent.text, version: consent.version, acceptedAt: consent.acceptedAt },
          source: `site:${ctx.actor.id}`,
          idempotencyKey,
          deleteAfter: collection.retentionDays ? new Date(now().getTime() + collection.retentionDays * DAY_MS).toISOString() : null,
          jobs: (deps.jobsFor?.(collection.name) ?? []).map((kind) => ({ kind, payload: { collection: collection.name } })),
          oneFor: heldValues(collection, data),
        });
      } catch (e) {
        if (isRecordTaken(e)) return { received: false as const, reason: "taken" as const };
        throw e;
      }
      return { received: true as const };
    },
  }) as AnyAction;
}

function parts(input: LeadInput): [LeadPart, string | number][] {
  const { person, ...rest } = input;
  const all: Partial<Record<LeadPart, string | number>> = { ...person, ...rest };
  return LEAD_PARTS.flatMap((p) => (all[p] === undefined ? [] : [[p, all[p]] as [LeadPart, string | number]]));
}

/** Says which times are free on a day, from a collection that holds one record for each day and time. */
export function availabilityAction(deps: SharedActionDeps, config: AvailabilityConfig): AnyAction {
  const now = deps.now ?? (() => new Date());
  return sharedAction("network/availability@1", {
    run: async ({ input }) => {
      const collection = await collectionNow(deps, config.collection);
      const fields = (collection?.oneFor ?? []).map((name) => ({ name, spec: collection?.fields[name] }));
      const day = fields.find((f) => f.spec?.type === "date");
      const time = fields.find((f) => f.spec?.type === "enum");
      if (!collection || fields.length !== 2 || !day || time?.spec?.type !== "enum") throw notSetUp("questions about free times");
      const options = time.spec.options.map((o) => ({ value: o.value, time: timeOfOption(o) }));
      // One option that is no time, and the answer would say less than is free, or more.
      if (options.some((o) => o.time === null) || options.length > 96) throw notSetUp("questions about free times");
      if (input.party !== undefined) {
        if (config.largestParty === undefined)
          throw new ActionError(422, "This site cannot say which times are free for a party of a given size. Ask without one.");
        if (input.party > config.largestParty) return { date: input.date, times: [] };
      }
      // A day that is over everywhere on Earth has no free times, as for a form's date field.
      if (input.date < new Date(now().getTime() - DAY_MS / 2).toISOString().slice(0, 10)) return { date: input.date, times: [] };
      // At most one live record for each option, so this is all of them.
      const taken = await deps.records.listRecords(deps.projectId, {
        collection: collection.name,
        where: { [day.name]: input.date },
        limit: 500,
      });
      if (taken.length === 500) throw notSetUp("questions about free times");
      const held = new Set(taken.map((r) => r.data[time.name]));
      const free = options.flatMap((o) => (o.time !== null && !held.has(o.value) ? [o.time] : []));
      return { date: input.date, times: [...new Set(free)].sort() };
    },
  }) as AnyAction;
}
