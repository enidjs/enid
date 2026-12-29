/**
 * The shared formats two connected sites speak (BUILD_PLAN M4-10; SPEC §11.5; threats T-15, T-22, T-23).
 * Pure. Security-critical: change only with tests.
 *
 * - With a shared format neither site needs code written for the other, and no model takes part.
 * - An action's id names its format: network.availability.v1, or network.availability.v1.tables. So
 *   both owners approve the format with the id, and a site knows what to send from the id alone. An
 *   action with such an id must use the format's own schemas (sharedFormatProblems).
 * - A format is never changed once released: another version is another format.
 * - A referral (network/lead@1) carries a person's details. It crosses only with a record of their
 *   consent, and it is the one thing a connected site may store here (isReferral).
 */
import { z } from "zod";
import type { ActionContext, ActionDef, Capability, DataClass, Exposure } from "./contracts";
import { parseAnswer } from "./forms";
import { isPlain, lines, words } from "./plain-text";

const Day = z.iso.date("Give a day as YYYY-MM-DD.");
/** A time of day at the site that is asked, such as 18:30. */
const TimeOfDay = z.iso.time({ precision: -1, error: "Give a time as HH:MM, such as 18:30." });
const Party = z.number().int().min(1).max(10_000);

/* ---------- availability ---------- */

export const AvailabilityInput = z.object({ date: Day, party: Party.optional() }).strict();
export type AvailabilityInput = z.infer<typeof AvailabilityInput>;
/** The times that are free that day. None means none are. Never who has the others. */
export const AvailabilityOutput = z.object({ date: Day, times: z.array(TimeOfDay).max(96) }).strict();
export type AvailabilityOutput = z.infer<typeof AvailabilityOutput>;

/* ---------- lead: a referral ---------- */

const Email = z
  .string()
  .max(254)
  .refine((s) => parseAnswer({ type: "email", label: "Email" }, s).ok && s.trim() === s && isPlain(s), "Give an email address.");
const Phone = z
  .string()
  .max(32)
  .refine((s) => parseAnswer({ type: "tel", label: "Phone" }, s).ok && s.trim() === s && isPlain(s), "Give a phone number.");

export const LeadInput = z
  .object({
    person: z
      .object({ name: words(200), email: Email.optional(), phone: Phone.optional() })
      .strict()
      .refine((p) => p.email !== undefined || p.phone !== undefined, "Give an email address or a phone number, or nobody can answer them."),
    /** What they want, in a few words. */
    interest: words(200).optional(),
    message: lines(2000).optional(),
    date: Day.optional(),
    time: TimeOfDay.optional(),
    party: Party.optional(),
  })
  .strict();
export type LeadInput = z.infer<typeof LeadInput>;
/** Nothing of what is stored comes back. "taken": someone else has that time, and nothing was stored. */
export const LeadOutput = z.discriminatedUnion("received", [
  z.object({ received: z.literal(true) }).strict(),
  z.object({ received: z.literal(false), reason: z.literal("taken") }).strict(),
]);
export type LeadOutput = z.infer<typeof LeadOutput>;

/**
 * The record that a person agreed to have their details passed on, as one site sends it to another:
 * what they agreed to, in the words they saw, and when. `ref` is its id where it is kept.
 */
export const SharedConsent = z
  .object({
    ref: z.uuid().toLowerCase(),
    text: lines(2000),
    version: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/),
    acceptedAt: z.iso.datetime(),
  })
  .strict();
export type SharedConsent = z.infer<typeof SharedConsent>;

/* ---------- the formats ---------- */

interface Format {
  readonly input: z.ZodObject;
  readonly output: z.ZodType;
  /** What an action of this format requires, exactly: decide() judges the other site's call by it. */
  readonly requires: Capability;
  readonly dataClasses: readonly DataClass[];
  /** What an owner reads before approving, unless the action says it better. */
  readonly description: string;
}
export const SHARED_FORMATS = Object.freeze({
  "network/availability@1": Object.freeze({
    input: AvailabilityInput,
    output: AvailabilityOutput,
    requires: "data.read",
    dataClasses: Object.freeze(["business"] as const),
    description: "Ask which times are free on a day",
  }),
  "network/lead@1": Object.freeze({
    input: LeadInput,
    output: LeadOutput,
    requires: "records.create",
    dataClasses: Object.freeze(["personal"] as const),
    description: "Pass on a customer: their name, how to reach them, and what they want",
  }),
}) satisfies Readonly<Record<string, Format>>;
export type SharedFormat = keyof typeof SHARED_FORMATS;
export type SharedInput<F extends SharedFormat> = z.infer<(typeof SHARED_FORMATS)[F]["input"]>;
export type SharedOutput<F extends SharedFormat> = z.infer<(typeof SHARED_FORMATS)[F]["output"]>;

export const isSharedFormat = (name: string): name is SharedFormat => Object.hasOwn(SHARED_FORMATS, name);

const SUFFIX = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** "network/lead@1" as an action id: "network.lead.v1", with a name of your own after it when there are several. */
export const sharedActionId = (format: SharedFormat, name?: string): string =>
  `${format.replace("/", ".").replace("@", ".v")}${name ? `.${name}` : ""}`;

/** The shared format an action id names, or null. */
export function formatOfAction(id: string): SharedFormat | null {
  const m = /^network\.([a-z]+)\.v([0-9]+)(?:\.([a-z0-9-]+))?$/.exec(id);
  if (!m || (m[3] !== undefined && !SUFFIX.test(m[3]))) return null;
  const format = `network/${m[1]}@${m[2]}`;
  return isSharedFormat(format) ? format : null;
}

/**
 * An action in a shared format, offered to connected sites:
 *
 *   export default sharedAction("network/availability@1", { run: async ({ input }) => ({ date: input.date, times: ["09:00"] }) });
 */
export function sharedAction<F extends SharedFormat>(
  format: F,
  def: {
    /** Names one of several of the same format: "tables" makes network.availability.v1.tables. */
    name?: string;
    /** What the owners of both sites read: one plain sentence. */
    description?: string;
    expose?: Extract<Exposure, "private" | "linked">;
    objectives?: { p95Ms: number; errorRate: number };
    run: (args: { input: SharedInput<F>; ctx: ActionContext }) => Promise<SharedOutput<F>> | SharedOutput<F>;
  },
): ActionDef<SharedInput<F>, SharedOutput<F>> {
  if (def.name !== undefined && !SUFFIX.test(def.name))
    throw new Error(
      `The name "${def.name}" of a ${format} action must be at most 32 lowercase letters, digits, and dashes, such as "tables".`,
    );
  const f = SHARED_FORMATS[format];
  return {
    id: sharedActionId(format, def.name),
    description: def.description ?? f.description,
    schema: format,
    input: f.input as unknown as z.ZodType<SharedInput<F>>,
    output: f.output as unknown as z.ZodType<SharedOutput<F>>,
    requires: f.requires,
    expose: def.expose ?? "linked",
    dataClasses: [...f.dataClasses],
    objectives: def.objectives ?? { p95Ms: 1000, errorRate: 0.01 },
    run: def.run,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;

/** Why an action is not what its id or its schema name says, as fix instructions. */
export function sharedFormatProblems(def: AnyAction): string[] {
  const at = `Action "${def.id}"`;
  const reserved = /^network\./.test(def.id) || def.schema?.startsWith("network/") === true;
  if (!reserved) return [];
  const format = formatOfAction(def.id);
  if (!format)
    return [
      `${at}: ids that start with "network." and schemas that start with "network/" name a shared format. Make it with sharedAction(${Object.keys(
        SHARED_FORMATS,
      )
        .map((f) => `"${f}"`)
        .join(" or ")}, ...), or give it another id and no such schema.`,
    ];
  const f: Format = SHARED_FORMATS[format];
  const same =
    def.schema === format &&
    (def.input as unknown) === f.input &&
    (def.output as unknown) === f.output &&
    def.requires === f.requires &&
    f.dataClasses.every((c) => def.dataClasses?.includes(c));
  return same ? [] : [`${at} is not in the shared format ${format} that its id names. Make it with sharedAction("${format}", ...).`];
}

/**
 * Whether an action takes a typed referral: the one thing a connected site may store here (decide(),
 * linkAccess "referral"). Everything is read from the action's own definition, never from a call.
 */
export const isReferral = (
  action: Pick<AnyAction, "id"> & Partial<Omit<AnyAction, "id" | "dataClasses">> & { dataClasses?: readonly DataClass[] },
): boolean =>
  action.expose === "linked" &&
  action.requires === "records.create" &&
  formatOfAction(action.id) === "network/lead@1" &&
  sharedFormatProblems(action as unknown as AnyAction).length === 0;

/* ---------- asking another site ---------- */

/** Why nothing useful came back. The words for people are in `error`. */
export type SiteCallProblem =
  /** There is no live connection, or the action is not in it. */
  | "not_connected"
  | "not_allowed"
  /** No record of consent that covers passing these details on. */
  | "consent_missing"
  /** This run read untrusted text, so it may not send words to another site. */
  | "tainted"
  /** What was to be sent is not in the format, so nothing was. */
  | "bad_input"
  /** The other site refused it. */
  | "refused"
  /** It could not be reached, or did not answer. */
  | "no_answer"
  /** It answered with something that is not in the format. */
  | "bad_answer"
  /** A dry run sends nothing. */
  | "dry_run";

export type SiteReply<O> =
  | { ok: true; site: string; output: O; replayed: boolean }
  | {
      ok: false;
      site: string;
      reason: SiteCallProblem;
      /** The other site may have done it although no answer came. Ask again only with the same key. */
      mayHaveArrived: boolean;
      error: string;
    };

export interface SiteCallOptions {
  /**
   * Names this one request, 16 to 128 letters, digits and _.:- . Sent again with the same key, a
   * referral is stored once. Default: a new one for each call.
   */
  key?: string;
  /**
   * For a person's details: the stored record they come from, and the versions of the consent wording
   * that say they may be passed on. The consent is read from that record. passOn: true instead of
   * versions when the person ticked the form's own box for that site ("passOn" on a form).
   */
  consent?: { record: string; versions: readonly string[] } | { record: string; passOn: true };
}

/** What a site may be asked, over the connections its owner approved (M4-10). */
export interface ConnectedSites {
  /** The sites this one is connected with now, and what each may be asked. */
  list(): Promise<{ connection: string; site: string; actions: { id: string; format: SharedFormat | null }[] }[]>;
  /** Asks a connected site in a shared format. Name the action instead of the format when it offers several of one. */
  call<F extends SharedFormat>(
    site: string,
    what: F | { format: F; action: string },
    input: SharedInput<F>,
    options?: SiteCallOptions,
  ): Promise<SiteReply<SharedOutput<F>>>;
  /** Uses another action of a connected site. `output` checks its answer: it is another site's words. */
  use<O>(
    site: string,
    action: string,
    input: Record<string, unknown>,
    options: { output: z.ZodType<O>; key?: string },
  ): Promise<SiteReply<O>>;
}
