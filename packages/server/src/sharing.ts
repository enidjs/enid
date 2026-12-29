/**
 * The owner's switches for connected sites (M4-10; threats T-15, T-22): whether they may ask which
 * times are free, whether they may pass customers on, and which form offers to pass its visitor on.
 *
 * - A switch is part of the site's content: "sharing" on a collection, "passOn" on a form. Turning
 *   one is a change set like any other, decided, recorded, and undone like any other.
 * - The app's code can name a collection too (createEnidApp's links). The owner's switch is above it:
 *   off is off, whatever the code says.
 * - A switch opens nothing by itself. What it offers is used only over a connection both owners
 *   approved that includes it, and one that is off is refused from the next call on.
 */
import {
  buildForms,
  freeTimesProblem,
  isTestimonialCollection,
  passOnProblem,
  passOnText,
  personFields,
  sharedActionId,
  takesCustomersProblem,
  MAX_PASS_ON,
  type CollectionData,
  type CollectionSharing,
  type FormSet,
  type GraphScanner,
  type Id,
  type Operation,
  type StorageAdapter,
  type VersionId,
} from "@enidjs/core";
import type { AvailabilityConfig, ReferralsConfig } from "./shared-actions";

export interface SharingDeps {
  projectId: Id;
  /** The environment whose published content counts. */
  environment: string;
  storage: Pick<StorageAdapter, "getPublishedVersion"> & GraphScanner;
  /** What the app's code names (createEnidApp's links). */
  code?: { availability?: AvailabilityConfig; referrals?: ReferralsConfig };
  /** The ready-made ones the app has an action of its own in place of, by id. They have no switch here. */
  replaced?: ReadonlySet<string>;
}

/** "times": which times are free. "customers": customers from other sites. */
export type SharedThing = "times" | "customers";
export const SHARED_THINGS = ["times", "customers"] as const satisfies readonly SharedThing[];

/** One switch, as the owner's page shows it. */
export interface SharingSwitch {
  on: boolean;
  /** The collection it is on for, by name. */
  collection: string | null;
  /** The collections it can be on for. */
  choices: { collection: string; label: string }[];
  /** Why it cannot be turned on, when it has no choices. */
  why: string | null;
}
/** A form that can offer to pass its visitor on, and the sites it does that for. */
export interface PassingForm {
  form: Id;
  title: string;
  /** Each with what its visitors read beside the box. */
  sites: { site: string; text: string }[];
}
export interface SharingView {
  /** Null when the app answers this with an action of its own, which has no switch. */
  times: SharingSwitch | null;
  customers: SharingSwitch | null;
  forms: PassingForm[];
}

/** A switch being turned. */
export type Turn = { what: SharedThing; on: boolean; collection: string } | { what: "pass"; on: boolean; form: Id; site: string };
/** What turning it changes: null when it is that way already. */
export type Turned = { ok: true; change: { base: VersionId; intent: string; ops: Operation[] } | null } | { ok: false; error: string };

export function sharing(deps: SharingDeps) {
  let kept: { version: string; set: FormSet } | null = null;
  /** The published collections and forms. A version never changes, so the newest is kept. */
  async function read(): Promise<{ version: string; set: FormSet } | null> {
    const version = await deps.storage.getPublishedVersion(deps.projectId, deps.environment);
    if (!version) return null;
    if (kept?.version === version) return kept;
    const now = { version, set: buildForms(await deps.storage.listNodes(deps.projectId, version, ["collection", "form"])) };
    kept = now;
    return now;
  }
  const live = async (): Promise<FormSet | null> => (await read())?.set ?? null;

  const named = (what: SharedThing) => (what === "times" ? deps.code?.availability : deps.code?.referrals)?.collection;
  /** The collection a switch is on for, or null when it is off. */
  function onFor(set: FormSet | null, what: SharedThing): string | null {
    for (const [name, c] of set?.collections ?? []) if (c.data.sharing?.[what] === true) return name;
    const code = named(what);
    return code !== undefined && set?.collections.get(code)?.data.sharing?.[what] !== false ? code : null;
  }
  const ids: Readonly<Record<string, SharedThing>> = {
    [sharedActionId("network/availability@1")]: "times",
    [sharedActionId("network/lead@1")]: "customers",
  };

  return {
    /** Whether connected sites may use one of the ready-made actions now. Null for an action that is not one. */
    async isOn(actionId: string): Promise<boolean | null> {
      const what = Object.hasOwn(ids, actionId) && !deps.replaced?.has(actionId) ? ids[actionId] : undefined;
      return what ? onFor(await live(), what) !== null : null;
    },
    async availability(): Promise<AvailabilityConfig | null> {
      const set = await live();
      const collection = onFor(set, "times");
      if (collection === null) return null;
      const largestParty =
        set?.collections.get(collection)?.data.sharing?.largestParty ??
        (named("times") === collection ? deps.code?.availability?.largestParty : undefined);
      return { collection, ...(largestParty === undefined ? {} : { largestParty }) };
    },
    async referrals(): Promise<ReferralsConfig | null> {
      const set = await live();
      const collection = onFor(set, "customers");
      if (collection === null) return null;
      if (named("customers") === collection) return deps.code?.referrals ?? null;
      const c = set?.collections.get(collection)?.data;
      return { collection, ...(c ? { fields: { ...personFields(c) } } : {}) };
    },
    /** A collection as it is published now, or null. */
    collection: async (name: string): Promise<CollectionData | null> => (await live())?.collections.get(name)?.data ?? null,

    /** Every switch as it is now. */
    async view(): Promise<SharingView> {
      const set = await live();
      const all = [...(set?.collections.values() ?? [])].map((c) => c.data).filter((c) => !isTestimonialCollection(c));
      const label = (c: CollectionData) => c.label ?? c.name;
      const one = (what: SharedThing, problem: (c: CollectionData) => string | null): SharingSwitch | null => {
        if (Object.entries(ids).some(([id, x]) => x === what && deps.replaced?.has(id))) return null;
        const collection = onFor(set, what);
        const fit = all.filter((c) => problem(c) === null || c.name === collection);
        const whys = new Set(all.map(problem));
        return {
          on: collection !== null,
          collection,
          choices: fit.map((c) => ({ collection: c.name, label: label(c) })),
          why: fit.length
            ? null
            : all.length === 0
              ? "Your site has no form that keeps what people send."
              : whys.size === 1
                ? ([...whys][0] ?? null)
                : null,
        };
      };
      return {
        times: one("times", freeTimesProblem),
        customers: one("customers", takesCustomersProblem),
        forms: [...(set?.forms ?? [])].flatMap(([form, data]) => {
          const c = set?.collections.get(data.collection)?.data;
          return c && passOnProblem(data, c) === null
            ? [
                {
                  form,
                  title: data.title ?? label(c),
                  sites: (data.passOn ?? []).map((p) => ({ site: p.site, text: p.text ?? passOnText(p.site) })),
                },
              ]
            : [];
        }),
      };
    },

    /** The change that turns one switch. It is proposed and published like any other. */
    async turn(t: Turn): Promise<Turned> {
      // The change is made against what is read here, so one made meanwhile is not overwritten.
      const { version: base, set } = (await read()) ?? { version: "", set: null };
      const no = (error: string): Turned => ({ ok: false, error });
      if (t.what === "pass") {
        const data = set?.forms.get(t.form);
        const c = data && set?.collections.get(data.collection)?.data;
        if (!data || !c) return no("That form is not on your site any more. Look at the page again.");
        const now = data.passOn ?? [];
        if (now.some((p) => p.site === t.site) === t.on) return { ok: true, change: null };
        const problem = t.on ? passOnProblem(data, c) : null;
        if (problem) return no(problem);
        if (t.on && now.length >= MAX_PASS_ON)
          return no(`One form can offer at most ${MAX_PASS_ON} other sites. Turn another one off first.`);
        const passOn = t.on ? [...now, { site: t.site, text: passOnText(t.site) }] : now.filter((p) => p.site !== t.site);
        const title = data.title ?? c.label ?? c.name;
        return {
          ok: true,
          change: {
            base,
            intent: `${t.on ? "Offer" : "Stop offering"} to send visitors' details to ${t.site} too, on the form "${title}"`,
            ops: [{ op: "setField", nodeId: t.form, path: ["passOn"], value: passOn }],
          },
        };
      }
      const { what, on } = t;
      const target = set?.collections.get(t.collection);
      if (!set || !target) return no("That part of your site is not there any more. Look at the page again.");
      const current = onFor(set, what);
      if ((current === t.collection) === on) return { ok: true, change: null };
      const problem = on ? (what === "times" ? freeTimesProblem : takesCustomersProblem)(target.data) : null;
      if (problem) return no(problem);
      const put = (c: { nodeId: Id; data: CollectionData }, value: boolean): Operation => {
        const next: CollectionSharing = { ...c.data.sharing, [what]: value };
        const party = Object.hasOwn(c.data.fields, "party") ? c.data.fields.party : undefined;
        // The most people the form takes is the most a free time takes, unless the owner says otherwise.
        if (what === "times" && value && next.largestParty === undefined && party?.type === "number" && party.max !== undefined)
          if (Number.isInteger(party.max) && party.max >= 1 && party.max <= 1000) next.largestParty = party.max;
        return { op: "setField", nodeId: c.nodeId, path: ["sharing"], value: { ...next } };
      };
      // One at a time: the one it was on for is turned off in the same change.
      const other = on && current !== null ? set.collections.get(current) : undefined;
      const label = target.data.label ?? target.data.name;
      const said = what === "times" ? "tell connected sites which times are free" : "take customers from connected sites";
      return {
        ok: true,
        change: {
          base,
          intent: `${on ? "Start to" : "Stop: no longer"} ${said} (${label})`,
          ops: [...(other ? [put(other, false)] : []), put(target, on)],
        },
      };
    },
  };
}
export type Sharing = ReturnType<typeof sharing>;
