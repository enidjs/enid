/**
 * Collections and forms (BUILD_PLAN M3-2; SPEC §4 rung 3, §5.5; threats T-13, T-15, T-34).
 *
 * A `collection` node is a data model: named, typed fields. Text, email, phone, and URL fields
 * are personal unless marked otherwise, so personal data is the safe default (T-15). Records are
 * stored by collection name and are never rolled back with content.
 *
 * A `form` node asks for a collection's fields over one or more steps. Each step may branch:
 * its `next` rules are tried in order and the first whose condition holds says where to go. A
 * rule may only jump forward (or to "submit"), so every path ends. Consent, when the form asks
 * for it, is shown on the final step and stored with the record: its wording, version, and time.
 *
 * Collections change by expand, migrate, contract (SPEC §5.5; T-34): a field may be added or
 * deprecated (forms stop asking for it; stored records keep it), but not removed, retyped, or
 * made non-personal, and a collection is not renamed. collectionChange says what to do instead.
 *
 * A field may say who sets it ("setBy": "staff") and what it starts as ("startsAs"), so a booking
 * starts as requested and its customer cannot confirm it.
 *
 * What a site shares with the sites it is connected with is here too: "sharing" on a collection and
 * "passOn" on a form. They are the owner's switches. Neither opens anything without a connection
 * both owners approved, and "passOn" sends nobody's details unless they ticked the box that names the site.
 *
 * Storage goes through RecordStore and DraftStore, implemented by each host's storage.
 */
import { z } from "zod";
import { PlainText } from "./components";
import type { Finding, Id, NodeType } from "./contracts";
import { isSiteDomain } from "./site-keys";

/* ------------------------------------------------------------------------------------------ */
/* Collections                                                                                */
/* ------------------------------------------------------------------------------------------ */

const FIELD_NAME = /^[a-z][a-zA-Z0-9]{0,31}$/;
const FieldName = z.string().regex(FIELD_NAME, "Field names start with a lowercase letter, then letters and digits (at most 32).");
const CollectionName = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, "Collection names are lowercase letters, digits, and dashes.");
/** A field name and a collection name, as the graph spells them: for other schemas that name one (app-pages.ts). */
export const FieldNameSchema = FieldName;
export const CollectionNameSchema = CollectionName;
const OptionValue = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Option values are lowercase letters, digits, and dashes.");

const fieldCommon = {
  /** Shown to visitors. */
  label: PlainText(200),
  /** Personal data: stored encrypted (M3-3), never sent to a model or shown to the public. */
  personal: z.boolean().optional(),
  /** No longer asked for by forms; stored records keep it. The way to retire a field. */
  deprecated: z.boolean().optional(),
  /**
   * Who sets it. "staff": no form asks for it, and nothing a customer sends sets it, on their own
   * records too (a booking's status). Without it, whoever may write the record sets it.
   */
  setBy: z.literal("staff", { error: 'setBy is "staff", or left out when whoever writes the record may set the field.' }).optional(),
  /** What a new record starts with where nothing was sent: an option's value, a text, a number, or true or false. */
  startsAs: z.union([z.string().min(1).max(2000), z.number().finite(), z.boolean()]).optional(),
};

export const FieldSpec = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), max: z.number().int().min(1).max(2000).optional(), ...fieldCommon }).strict(),
  z.object({ type: z.literal("longtext"), max: z.number().int().min(1).max(20_000).optional(), ...fieldCommon }).strict(),
  z.object({ type: z.literal("email"), ...fieldCommon }).strict(),
  z.object({ type: z.literal("tel"), ...fieldCommon }).strict(),
  z.object({ type: z.literal("url"), ...fieldCommon }).strict(),
  z
    .object({
      type: z.literal("number"),
      min: z.number().finite().optional(),
      max: z.number().finite().optional(),
      integer: z.boolean().optional(),
      ...fieldCommon,
    })
    .strict(),
  z
    .object({
      type: z.literal("date"),
      /** "today": a day that is over is refused. It counts as over once it is over everywhere on Earth. */
      notBefore: z.literal("today", { error: 'notBefore is "today", or left out for any day.' }).optional(),
      ...fieldCommon,
    })
    .strict(),
  z.object({ type: z.literal("boolean"), ...fieldCommon }).strict(),
  /** Another record, by its id: the ticket a reply belongs to. A customer may name only a record of their own. */
  z.object({ type: z.literal("reference"), collection: CollectionName, ...fieldCommon }).strict(),
  z
    .object({
      type: z.literal("enum"),
      options: z
        .array(z.object({ value: OptionValue, label: PlainText(200) }).strict())
        .min(1)
        .max(50),
      ...fieldCommon,
    })
    .strict(),
]);
export type FieldSpec = z.infer<typeof FieldSpec>;

/** Whether a field holds personal data: as marked, else true for free text, email, phone, and URL. */
export const isPersonal = (f: FieldSpec): boolean => f.personal ?? ["text", "longtext", "email", "tel", "url"].includes(f.type);

/** Why a field's startsAs is not a value it can hold, or null. */
function startsAsProblem(f: FieldSpec): string | null {
  const v = f.startsAs;
  if (v === undefined) return null;
  if (isPersonal(f)) return 'is personal, so it has no starting value. Remove "startsAs", or mark it "personal": false.';
  if (f.type === "reference") return 'names another record, so it has no starting value. Remove "startsAs".';
  // Judged the same on every day: a version that was valid when it was published stays valid.
  if (f.type === "date" && f.notBefore) return 'takes today or later, so it has no fixed starting value. Remove "startsAs".';
  if (f.type === "boolean") return typeof v === "boolean" ? null : 'has a "startsAs" that is not true or false.';
  if (f.type === "number" ? typeof v !== "number" : typeof v !== "string")
    return `has a "startsAs" that is not a ${f.type === "number" ? "number" : "text"}.`;
  const r = parseAnswer(f, String(v));
  if (r.ok) return null;
  return `cannot start as ${JSON.stringify(v).slice(0, 80)}. ${f.type === "enum" ? `Use one of its options: ${f.options.map((o) => o.value).join(", ")}.` : r.error}`;
}

/** What a new record of a collection starts with, by field. Never a personal or a deprecated field. */
export function startingValues(c: CollectionData): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {};
  for (const [name, f] of Object.entries(c.fields))
    if (f.startsAs !== undefined && !f.deprecated && startsAsProblem(f) === null) out[name] = f.startsAs;
  return out;
}

/** A field's starting value as a form shows it: "on" for a ticked box, else its text. "" when it has none. */
export const startAnswer = (f: FieldSpec): string =>
  f.startsAs === undefined || f.deprecated ? "" : typeof f.startsAs === "boolean" ? (f.startsAs ? "on" : "") : String(f.startsAs);

/** Who may do what to a collection's records from the app itself: "own" (their own records) or "none". */
export const RecordAccessRule = z.enum(["own", "none"]);
export type RecordAccessRule = z.infer<typeof RecordAccessRule>;

/** What a record can have done to it by a signed-in visitor of the app. */
export const RECORD_OPS = ["create", "read", "update", "archive"] as const;
export type RecordOp = (typeof RECORD_OPS)[number];

/**
 * A collection's access rules for the app's own signed-in customers (Enid Auth "visitor"
 * accounts). Every operation is "none" unless set to "own": a visitor then creates records they
 * own, and reads, changes or archives only those. Staff read records through the operator API.
 */
export const CollectionAccess = z
  .object({
    visitor: z
      .object({
        create: RecordAccessRule.optional(),
        read: RecordAccessRule.optional(),
        update: RecordAccessRule.optional(),
        archive: RecordAccessRule.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CollectionAccess = z.infer<typeof CollectionAccess>;

/**
 * What connected sites may do with a collection (M4-10). True turns it on, and false turns it off even
 * where the app's code names this collection. Left out, the code decides.
 */
export const CollectionSharing = z
  .object({
    /** They may ask which times are free on a day: times, never who has the others. */
    times: z.boolean().optional(),
    /** The largest party any free time takes. Without it, a question that names a party is refused. */
    largestParty: z.number().int().min(1).max(1000).optional(),
    /** They may pass a customer on, with that person's consent. Each is stored here as a form's submission is. */
    customers: z.boolean().optional(),
  })
  .strict();
export type CollectionSharing = z.infer<typeof CollectionSharing>;

export const CollectionData = z
  .object({
    /** Records are stored under this name. It does not change. */
    name: CollectionName,
    label: PlainText(200).optional(),
    fields: z.record(FieldName, FieldSpec).refine((f) => Object.keys(f).length >= 1 && Object.keys(f).length <= 100, "1 to 100 fields."),
    /** Records are deleted after this many days. */
    retentionDays: z.number().int().min(1).max(3650).optional(),
    /**
     * Testimonials (M3-14): records here are words people give to be published. The collection
     * holds "quote" and "displayName" (and may hold "location"), marked "personal": false, and its
     * forms ask consent to publish. A testimonial node cites one record; the words stay in it.
     */
    testimonials: z.boolean().optional(),
    /**
     * One record at a time for each combination of these fields: ["day", "time"] lets one booking
     * have a time. An archived record frees it. A record that leaves one of them empty is not held to it.
     */
    oneFor: z.array(FieldName).min(1).max(4).optional(),
    /** Who may use this collection's records from the app (records.own.*). Default: nobody. */
    access: CollectionAccess.optional(),
    /** What the sites this one is connected with may do with it. */
    sharing: CollectionSharing.optional(),
  })
  .strict();
export type CollectionData = z.infer<typeof CollectionData>;

/** A collection's rule for one operation by a signed-in visitor: "none" unless it says "own". */
export const visitorAccess = (c: CollectionData, op: RecordOp): RecordAccessRule => (c.access?.visitor?.[op] === "own" ? "own" : "none");

/** Why a collection's oneFor cannot work, as fix instructions. */
function oneForProblems(c: CollectionData): string[] {
  const out: string[] = [];
  const names = c.oneFor ?? [];
  if (new Set(names).size !== names.length) out.push(`"oneFor" names a field twice. Name each once.`);
  for (const name of new Set(names)) {
    const f = Object.hasOwn(c.fields, name) ? c.fields[name] : undefined;
    if (!f) out.push(`"oneFor" names "${name}", which is not one of its fields.`);
    else if (f.deprecated) out.push(`"oneFor" names "${name}", which is deprecated. Name a field that forms still ask for.`);
    else if (isPersonal(f))
      out.push(`"oneFor" names "${name}", which is personal, so it is sealed and cannot be compared. Name another field.`);
  }
  return out;
}

/** What no other live record of the collection may have too, or null when nothing is held to it. */
export function heldValues(c: CollectionData, data: Readonly<Record<string, FieldValue>>): Record<string, FieldValue> | null {
  if (!c.oneFor?.length) return null;
  const out: Record<string, FieldValue> = {};
  for (const name of c.oneFor) {
    const v = Object.hasOwn(data, name) ? data[name] : undefined;
    if (v === undefined) return null;
    out[name] = v;
  }
  return out;
}

/** Tells a person that another record has what they chose: "Day and Time: already taken. Choose another." */
export const takenMessage = (c: CollectionData): string =>
  `${(c.oneFor ?? []).map((name) => c.fields[name]?.label ?? name).join(" and ")}: already taken. Choose another.`;

/** The fields of a testimonial record: required ones first. */
export const TESTIMONIAL_FIELDS = { required: ["quote", "displayName"], optional: ["location"] } as const;

export const isTestimonialCollection = (c: CollectionData): boolean => c.testimonials === true;

/** Why a testimonials collection cannot hold publishable words, as fix instructions. */
function testimonialFieldProblems(c: CollectionData): string[] {
  if (!isTestimonialCollection(c)) return [];
  const out: string[] = [];
  // A testimonial publishes words as they were given with consent. A visitor who could change or
  // archive the record would change what is published, so these records are never a visitor's.
  const visitor = c.access?.visitor;
  if (visitor && Object.values(visitor).some((rule) => rule === "own"))
    out.push(
      `Testimonials collection "${c.name}" gives visitors access to its records. Its words are published as given, so remove "access.visitor" (or set each operation to "none"), and keep visitors' own records in another collection.`,
    );
  for (const name of [...TESTIMONIAL_FIELDS.required, ...TESTIMONIAL_FIELDS.optional]) {
    const f = Object.hasOwn(c.fields, name) ? c.fields[name] : undefined;
    const required = (TESTIMONIAL_FIELDS.required as readonly string[]).includes(name);
    if (!f) {
      if (required) out.push(`Testimonials collection "${c.name}" needs a "${name}" text field marked "personal": false.`);
      continue;
    }
    if (f.type !== "text" && f.type !== "longtext") out.push(`Testimonials collection "${c.name}": "${name}" must be text or longtext.`);
    else if (isPersonal(f))
      out.push(
        `Testimonials collection "${c.name}": "${name}" is personal, so it would be sealed and could not be shown. Mark it "personal": false; people give it to be published.`,
      );
  }
  return out;
}

/* ---------- what connected sites may do with a collection ---------- */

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

/** Most times a day can have for its free ones to be told. */
const MAX_TIMES = 96;

/** Why a collection cannot say which times are free, in an owner's words, or null when it can. */
export function freeTimesProblem(c: CollectionData): string | null {
  const held = (c.oneFor ?? []).map((name) => c.fields[name]);
  const time = held.find((f) => f?.type === "enum");
  if (held.length !== 2 || !held.some((f) => f?.type === "date") || time?.type !== "enum")
    return "Two people can book the same day and time here, so your site cannot tell which times are free.";
  if (time.options.length > MAX_TIMES || time.options.some((o) => timeOfOption(o) === null))
    return "Some of the times people choose from are not times of day, such as 18:30 or 6 pm.";
  return null;
}

/** The fields of a collection that hold a person's name, how to reach them, and their message. */
export interface PersonFields {
  name?: string;
  email?: string;
  phone?: string;
  message?: string;
}
/** Found by name, or as the only personal field of that type. A deprecated field and one only staff set do not count. */
export function personFields(c: CollectionData): PersonFields {
  const open = Object.entries(c.fields).filter(([, f]) => !f.deprecated && f.setBy !== "staff" && isPersonal(f));
  const find = (name: string, types: readonly FieldSpec["type"][], byType = true) => {
    const of = open.filter(([, f]) => types.includes(f.type));
    return of.find(([k]) => k === name)?.[0] ?? (byType && of.length === 1 ? of[0]?.[0] : undefined);
  };
  const out: PersonFields = {};
  const found = {
    name: find("name", ["text"]),
    email: find("email", ["email"]),
    phone: find("phone", ["tel"]),
    message: find("message", ["longtext"]),
  };
  for (const [k, v] of Object.entries(found)) if (v !== undefined) out[k as keyof PersonFields] = v;
  return out;
}

/** Why a collection cannot take customers from other sites, in an owner's words, or null when it can. */
export function takesCustomersProblem(c: CollectionData): string | null {
  if (isTestimonialCollection(c)) return "It holds words people gave to be published, not customers.";
  const f = personFields(c);
  const bare = (["name", "email", "phone", "message"] as const).find((p) => !f[p] && c.fields[p] && !isPersonal(c.fields[p]));
  if (bare) return `Its field "${bare}" is not marked personal, so a customer's details would not be sealed.`;
  const missing = [f.name ? "" : "a name", f.email ? "" : "an email address", f.message ? "" : "a message"].filter(Boolean);
  return missing.length ? `It has no place for ${missing.join(" and ")}, so a customer from another site could not be kept.` : null;
}

/** Why a form's visitors cannot be passed on to another site, in an owner's words, or null when they can. */
export function passOnProblem(form: Pick<FormData, "steps">, c: CollectionData): string | null {
  if (isTestimonialCollection(c)) return "It asks for words to publish, not for a customer.";
  const asked = form.steps.flatMap((s) => s.fields);
  if (asked.some((x) => c.fields[x.field]?.type === "reference")) return "It is for customers who are signed in, about their own records.";
  const f = personFields(c);
  const needs = (name: string | undefined) => name !== undefined && asked.some((x) => x.field === name && x.required === true);
  return needs(f.name) && needs(f.email) ? null : "It does not require a name and an email address, so another site could not answer.";
}

/** Why a collection change is not an expansion, as fix instructions. Empty when it is one. */
export function collectionChange(before: CollectionData, after: CollectionData): string[] {
  const out: string[] = [];
  if (before.name !== after.name)
    out.push(
      `Renaming collection "${before.name}" to "${after.name}" would separate it from its stored records. Keep the name; change its label instead.`,
    );
  for (const [name, was] of Object.entries(before.fields)) {
    const now = Object.hasOwn(after.fields, name) ? after.fields[name] : undefined;
    if (!now) {
      out.push(`Removing field "${name}" would drop it from stored records and from forms open now. Mark it "deprecated": true instead.`);
      continue;
    }
    if (now.type !== was.type)
      out.push(
        `Changing field "${name}" from ${was.type} to ${now.type} would leave stored records of the old type. Add a new field and deprecate "${name}".`,
      );
    else if (now.type === "reference" && was.type === "reference" && now.collection !== was.collection)
      out.push(
        `Pointing field "${name}" at "${now.collection}" would leave stored records naming records of "${was.collection}". Add a new field and deprecate "${name}".`,
      );
    else if (isPersonal(was) && !isPersonal(now))
      out.push(`Field "${name}" is personal, and its stored values are kept as personal data. Add a new, non-personal field instead.`);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Forms                                                                                      */
/* ------------------------------------------------------------------------------------------ */

const StepId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "Step ids are lowercase letters, digits, and dashes.");
/** Where a form goes when it is done. */
export const SUBMIT = "submit";

export const Condition = z
  .object({
    field: FieldName,
    equals: z.union([z.string().max(200), z.number().finite(), z.boolean()]).optional(),
    in: z.array(z.string().max(200)).min(1).max(50).optional(),
    filled: z.boolean().optional(),
  })
  .strict()
  .refine((c) => [c.equals, c.in, c.filled].filter((x) => x !== undefined).length === 1, "Give exactly one of equals, in, or filled.");
export type Condition = z.infer<typeof Condition>;

/** Most sites one form can offer to pass its visitor on to. */
export const MAX_PASS_ON = 3;
/** The words of the box, unless the owner writes others. They name the site, so a visitor knows who gets their details. */
export const passOnText = (site: string): string => `Also send this to ${site}, so they can get in touch with me.`;

export const FormData = z
  .object({
    title: PlainText(200).optional(),
    /** The collection submissions are stored in, by name. */
    collection: CollectionName,
    steps: z
      .array(
        z
          .object({
            id: StepId,
            title: PlainText(200).optional(),
            description: PlainText(1000).optional(),
            fields: z
              .array(
                z
                  .object({
                    field: FieldName,
                    required: z.boolean().optional(),
                    /** Overrides the collection's label on this form. */
                    label: PlainText(200).optional(),
                    help: PlainText(500).optional(),
                    placeholder: PlainText(200).optional(),
                  })
                  .strict(),
              )
              .min(1)
              .max(30),
            /** Tried in order; the first whose condition holds wins. Without a match, the next step. */
            next: z
              .array(z.object({ if: Condition.optional(), goto: z.union([StepId, z.literal(SUBMIT)]) }).strict())
              .max(20)
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(10),
    /** Shown on the final step; the visitor must agree unless required is false. */
    consent: z
      .object({
        text: PlainText(2000),
        version: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/, "A short version label, like 2026-11 or v2."),
        required: z.boolean().optional(),
        /** The wording lets the site publish what the visitor writes (M3-14). Stamped on the record. */
        publish: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /**
     * Connected sites a visitor may have their details sent to as well (M4-10). Each is a box of its
     * own beside the consent: never ticked for them and never required. It shows while the connection
     * includes it. What they agreed to, and to which site, is kept with the record.
     */
    passOn: z
      .array(
        z
          .object({
            site: z.string().max(128).refine(isSiteDomain, "Name the connected site by its address, such as table.example."),
            /** What the visitor reads beside the box. It has to name the site by that address. */
            text: PlainText(500).optional(),
          })
          .strict()
          .refine((p) => p.text === undefined || p.text.toLowerCase().includes(p.site), {
            message: "The text has to name the site by its address, so a visitor knows who gets their details.",
          }),
      )
      .max(MAX_PASS_ON)
      .refine((p) => new Set(p.map((x) => x.site)).size === p.length, "Name each site once.")
      .optional(),
    submitLabel: PlainText(60).optional(),
    successMessage: PlainText(1000).optional(),
    /** A same-site path to go to after a submission, instead of showing the message. */
    successPath: z
      .string()
      .max(512)
      .regex(/^\/(?!\/)[A-Za-z0-9._~\-/]*$/, "A same-site path starting with /.")
      .optional(),
    /** How long after this form is replaced a visitor who opened it may still submit it (A3.7). */
    graceHours: z.number().int().min(1).max(720).optional(),
  })
  .strict();
export type FormData = z.infer<typeof FormData>;
export type FormStep = FormData["steps"][number];

export const DEFAULT_GRACE_HOURS = 72;
export const DEFAULT_SUCCESS = "Thank you. We received your message.";

/** Answers as the visitor typed them: strings, and "on" for a ticked box. */
export type Answers = Record<string, string>;

/** Whether a branch condition holds for these answers. */
export function holds(c: Condition, answers: Answers): boolean {
  const raw = Object.hasOwn(answers, c.field) ? (answers[c.field] ?? "") : "";
  const value = raw.trim();
  if (c.filled !== undefined) return c.filled === (value !== "" && value !== "off");
  if (c.in !== undefined) return c.in.includes(value);
  if (typeof c.equals === "boolean") return c.equals === (value === "on" || value === "true");
  if (typeof c.equals === "number") return value !== "" && Number(value) === c.equals;
  return value === c.equals;
}

/** The step after this one for these answers, or SUBMIT. */
export function nextStep(form: FormData, stepId: string, answers: Answers): string {
  const i = form.steps.findIndex((s) => s.id === stepId);
  const step = form.steps[i];
  if (!step) return SUBMIT;
  for (const rule of step.next ?? []) if (!rule.if || holds(rule.if, answers)) return rule.goto;
  return form.steps[i + 1]?.id ?? SUBMIT;
}

/* ------------------------------------------------------------------------------------------ */
/* Values                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]+\.[^\s@<>"]{2,}$/;
const TEL = /^\+?[0-9 ()\-.]{3,32}$/;
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEB = /^https?:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?([/?#][^\s"<>\\`]*)?$/i;

/** The earliest day that is still today somewhere on Earth (UTC-12), as a date field holds it. */
const earliestToday = (now: Date): string => new Date(now.getTime() - 12 * 3_600_000).toISOString().slice(0, 10);

/** A visitor's answer as a stored value, or why it is not valid. Empty answers are undefined. */
export function parseAnswer(
  f: FieldSpec,
  raw: string | undefined,
  now: Date = new Date(),
): { ok: true; value: string | number | boolean | undefined } | { ok: false; error: string } {
  if (f.type === "boolean") return { ok: true, value: raw === "on" || raw === "true" };
  const v = (raw ?? "").trim();
  if (v === "") return { ok: true, value: undefined };
  switch (f.type) {
    case "text":
    case "longtext": {
      const max = f.max ?? (f.type === "text" ? 200 : 5000);
      return v.length <= max ? { ok: true, value: v } : { ok: false, error: `Use at most ${max} characters.` };
    }
    case "email":
      return v.length <= 254 && EMAIL.test(v)
        ? { ok: true, value: v }
        : { ok: false, error: "Enter an email address, like name@example.com." };
    case "tel":
      return TEL.test(v) && (v.match(/[0-9]/g)?.length ?? 0) >= 3 ? { ok: true, value: v } : { ok: false, error: "Enter a phone number." };
    case "url":
      return v.length <= 2048 && WEB.test(v) ? { ok: true, value: v } : { ok: false, error: "Enter a web address starting with https://." };
    case "number": {
      const n = Number(v);
      if (!Number.isFinite(n)) return { ok: false, error: "Enter a number." };
      if (f.integer && !Number.isInteger(n)) return { ok: false, error: "Enter a whole number." };
      if (f.min !== undefined && n < f.min) return { ok: false, error: `Enter ${f.min} or more.` };
      if (f.max !== undefined && n > f.max) return { ok: false, error: `Enter ${f.max} or less.` };
      return { ok: true, value: n };
    }
    case "date": {
      const ok =
        /^\d{4}-\d{2}-\d{2}$/.test(v) &&
        !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
        new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
      if (!ok) return { ok: false, error: "Enter a date as YYYY-MM-DD." };
      return f.notBefore === "today" && v < earliestToday(now)
        ? { ok: false, error: "That day is in the past. Choose today or later." }
        : { ok: true, value: v };
    }
    case "reference":
      return RECORD_ID.test(v) ? { ok: true, value: v.toLowerCase() } : { ok: false, error: "Send the id of a record." };
    case "enum":
      return f.options.some((o) => o.value === v) ? { ok: true, value: v } : { ok: false, error: "Choose one of the options." };
  }
}

/**
 * An answer the API Monitor gives a field in a dry run (M3-11): the simplest valid one for its
 * type and limits. A field that no answer can satisfy (a number with min above max) shows up as a
 * step that refuses the monitor.
 */
export function syntheticAnswer(f: FieldSpec, now: Date = new Date()): string {
  switch (f.type) {
    case "text":
    case "longtext":
      return "Monitor".slice(0, f.max ?? 7);
    case "email":
      return "monitor@example.com";
    case "tel":
      return "+1 555 0100";
    case "url":
      return "https://example.com/";
    case "number": {
      const n = f.min ?? (f.max !== undefined ? Math.min(f.max, 1) : 1);
      return String(f.integer ? Math.ceil(n) : n);
    }
    case "date":
      return f.notBefore === "today" ? new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10) : "2026-01-15";
    case "boolean":
      return "on";
    case "reference":
      return "00000000-0000-4000-8000-000000000000";
    case "enum":
      return f.options[0]?.value ?? "";
  }
}

/* ------------------------------------------------------------------------------------------ */
/* A version's collections and forms                                                          */
/* ------------------------------------------------------------------------------------------ */

export interface FormSet {
  /** Valid collections by name. */
  collections: ReadonlyMap<string, { nodeId: Id; data: CollectionData }>;
  /** Valid forms by node id. */
  forms: ReadonlyMap<Id, FormData>;
  findings: Finding[];
}

/** Checks every collection and form in a version together. */
export function buildForms(nodes: readonly { id: Id; type: NodeType; data: unknown }[]): FormSet {
  const findings: Finding[] = [];
  const add = (nodeId: Id, code: string, message: string) => {
    if (findings.length < 50) findings.push({ level: "error", step: "structural", code, message, nodeId });
  };
  const issues = (nodeId: Id, code: string, what: string, error: z.ZodError) => {
    for (const i of error.issues.slice(0, 5))
      add(nodeId, code, `${what} "${nodeId}" ${i.path.length ? i.path.join(".") : "(data)"}: ${i.message}`);
  };
  const sorted = [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const collections = new Map<string, { nodeId: Id; data: CollectionData }>();
  for (const n of sorted.filter((x) => x.type === "collection")) {
    const p = CollectionData.safeParse(n.data);
    if (!p.success) {
      issues(n.id, "collection.invalid", "Collection", p.error);
      continue;
    }
    const other = collections.get(p.data.name);
    if (other) {
      add(
        n.id,
        "collection.duplicate",
        `Collection "${n.id}" uses the name "${p.data.name}", which "${other.nodeId}" already has. Names are unique.`,
      );
      continue;
    }
    let ok = true;
    for (const [name, f] of Object.entries(p.data.fields)) {
      if (f.type === "number" && f.min !== undefined && f.max !== undefined && f.min > f.max) {
        add(n.id, "collection.invalid", `Collection "${n.id}" field "${name}": min is above max.`);
        ok = false;
      }
      if (f.type === "enum" && new Set(f.options.map((o) => o.value)).size !== f.options.length) {
        add(n.id, "collection.invalid", `Collection "${n.id}" field "${name}": option values repeat.`);
        ok = false;
      }
      const start = startsAsProblem(f);
      if (start) {
        add(n.id, "collection.invalid", `Collection "${n.id}" field "${name}" ${start}`);
        ok = false;
      }
    }
    for (const problem of oneForProblems(p.data)) {
      add(n.id, "collection.invalid", `Collection "${n.id}" ${problem}`);
      ok = false;
    }
    for (const problem of testimonialFieldProblems(p.data)) add(n.id, "collection.testimonials", problem);
    for (const [key, problem] of [
      ["times", freeTimesProblem(p.data)],
      ["customers", takesCustomersProblem(p.data)],
    ] as const) {
      if (p.data.sharing?.[key] !== true) continue;
      const first = [...collections.values()].find((c) => c.data.sharing?.[key] === true);
      const why = problem ?? (first ? `Collection "${first.nodeId}" shares this already, and one place at a time can.` : null);
      if (!why) continue;
      add(n.id, "collection.sharing", `Collection "${n.id}" cannot have "sharing.${key}" on. ${why} Set it to false, or fix that.`);
      ok = false;
    }
    if (ok) collections.set(p.data.name, { nodeId: n.id, data: p.data });
  }

  // A reference names a collection of this version whose records customers may read, and so may name.
  // Every problem is found first, so which collection comes first does not matter.
  const broken: string[] = [];
  for (const [name, c] of collections)
    for (const [field, f] of Object.entries(c.data.fields)) {
      if (f.type !== "reference" || f.deprecated) continue;
      const target = collections.get(f.collection);
      const problem = !target
        ? `names collection "${f.collection}", which does not exist. Create it, or name another.`
        : visitorAccess(target.data, "read") !== "own"
          ? `names collection "${f.collection}", whose records customers cannot read. Set its access.visitor.read to "own".`
          : null;
      if (!problem) continue;
      add(c.nodeId, "collection.invalid", `Collection "${c.nodeId}" field "${field}" ${problem}`);
      broken.push(name);
    }
  for (const name of broken) collections.delete(name);

  const forms = new Map<Id, FormData>();
  for (const n of sorted.filter((x) => x.type === "form")) {
    const p = FormData.safeParse(n.data);
    if (!p.success) {
      issues(n.id, "form.invalid", "Form", p.error);
      continue;
    }
    const form = p.data;
    const before = findings.length;
    const coll = collections.get(form.collection);
    if (!coll) {
      add(
        n.id,
        "form.collection",
        `Form "${n.id}" stores into collection "${form.collection}", which does not exist. Create it, or use one of: ${[...collections.keys()].join(", ") || "(none)"}.`,
      );
      continue;
    }
    if (isTestimonialCollection(coll.data) && (form.consent?.publish !== true || form.consent.required === false))
      add(
        n.id,
        "form.consent",
        `Form "${n.id}" asks for testimonials, so its consent must say they may be published: set "publish": true, and leave it required.`,
      );
    const notPassed = form.passOn?.length ? passOnProblem(form, coll.data) : null;
    if (notPassed) add(n.id, "form.pass_on", `Form "${n.id}" cannot have "passOn". ${notPassed} Remove "passOn", or ask for both.`);
    const ids = form.steps.map((s) => s.id);
    if (new Set(ids).size !== ids.length) add(n.id, "form.steps", `Form "${n.id}" has steps with the same id. Each step id is unique.`);
    const seen = new Set<string>();
    form.steps.forEach((step, i) => {
      for (const entry of step.fields) {
        const f = Object.hasOwn(coll.data.fields, entry.field) ? coll.data.fields[entry.field] : undefined;
        if (!f)
          add(
            n.id,
            "form.field",
            `Form "${n.id}" step "${step.id}" asks for "${entry.field}", which collection "${form.collection}" does not have. Add it to the collection first.`,
          );
        else if (f.deprecated)
          add(
            n.id,
            "form.field",
            `Form "${n.id}" step "${step.id}" asks for "${entry.field}", which is deprecated. Remove it from the form.`,
          );
        else if (f.setBy === "staff")
          add(
            n.id,
            "form.field",
            `Form "${n.id}" step "${step.id}" asks for "${entry.field}", which only staff set. Remove it from the form, or remove "setBy" from the field.`,
          );
        if (seen.has(entry.field)) add(n.id, "form.field", `Form "${n.id}" asks for "${entry.field}" twice. Ask once.`);
        seen.add(entry.field);
      }
      for (const rule of step.next ?? []) {
        if (rule.goto !== SUBMIT) {
          const j = ids.indexOf(rule.goto);
          if (j < 0)
            add(
              n.id,
              "form.branch",
              `Form "${n.id}" step "${step.id}" goes to "${rule.goto}", which is not a step. Use a step id or "submit".`,
            );
          else if (j <= i)
            add(
              n.id,
              "form.branch",
              `Form "${n.id}" step "${step.id}" goes back to "${rule.goto}". A step may only go forward, so every path ends.`,
            );
        }
        if (rule.if && !seen.has(rule.if.field))
          add(
            n.id,
            "form.branch",
            `Form "${n.id}" step "${step.id}" branches on "${rule.if.field}", which is not asked for by then. Branch on a field from this step or an earlier one.`,
          );
      }
    });
    if (findings.length === before) forms.set(n.id, form);
  }
  return { collections, forms, findings };
}

/* ------------------------------------------------------------------------------------------ */
/* Storage                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export type FieldValue = string | number | boolean;

/** Encrypted bytes (AES-256-GCM, base64: nonce then ciphertext) and the id of the key that sealed them. */
export interface Sealed {
  ciphertext: string;
  keyId: string;
}

/** A delivery job, committed in the same transaction as its record (I6). Never holds personal data. */
export interface NewJob {
  kind: string;
  payload: Record<string, string>;
}

/** A connected site a visitor let their details go to: its domain, and the words they ticked. */
export interface PassedOn {
  site: string;
  text: string;
  /** Names the wording: it changes when the words do. */
  version: string;
}

export interface NewRecord {
  projectId: Id;
  collection: string;
  /** Fields that are not personal. */
  data: Record<string, FieldValue>;
  /** Personal fields, encrypted as one JSON object (T-15); null when there are none. */
  pii: Sealed | null;
  /**
   * What the visitor agreed to: the wording, its version, when, and whether it lets the site publish
   * their words. passOn: the connected sites they ticked a box for, each with the words beside it. When
   * they agreed to nothing but that, the wording is the first box's.
   */
  consent: { text: string; version: string; acceptedAt: string; publish?: true; passOn?: PassedOn[] } | null;
  /** Where it came from, e.g. "form:contact@<version>". */
  source: string;
  /** The same key stores one record, however often it is sent (T-14). */
  idempotencyKey: string;
  deleteAfter: string | null;
  /** Delivery jobs, stored with the record or not at all. A repeat stores neither. */
  jobs: NewJob[];
  /** The visitor account that owns it (records.own.*), or null/absent for a form's or staff's record. */
  ownerAccountId?: string | null;
  /** Store it only while no other live record of the collection has all these values (heldValues); else RecordTakenError. */
  oneFor?: Record<string, FieldValue> | null;
}

/** Another live record has the values this one may be the only one to have. Nothing was stored. */
export class RecordTakenError extends Error {
  override name = "RecordTakenError";
  constructor() {
    super("Another record has these values, and the collection allows one. Nothing was stored.");
  }
}

/**
 * Whether an error is a store's RecordTakenError. By name, not by class: next dev loads this module
 * once for pages and once for routes, over one shared store, so the class may be the other copy's.
 */
export const isRecordTaken = (e: unknown): boolean => e instanceof Error && e.name === "RecordTakenError";

/** A record as stored. Personal fields stay sealed until a reader with the key opens them. */
export interface StoredRecord {
  id: string;
  collection: string;
  data: Record<string, FieldValue>;
  pii: Sealed | null;
  consent: NewRecord["consent"];
  source: string | null;
  idempotencyKey: string;
  createdAt: string;
  /** The visitor account that owns it, or null. */
  ownerAccountId: string | null;
  /** When it was last changed after it was stored, or null. */
  updatedAt: string | null;
  /** When it was archived (a soft delete), or null. */
  archivedAt: string | null;
}

/** The most fields a record query may match on. */
export const RECORD_WHERE_MAX = 8;

export interface RecordQuery {
  collection: string;
  /** Only records this visitor account owns. Absent: every owner (staff reads). */
  owner?: string;
  /** Only records whose non-personal fields equal these values. Personal fields are sealed and cannot be matched. */
  where?: Record<string, FieldValue>;
  /** The id of the last record of the page before: the next page starts after it. */
  cursor?: string | null;
  limit: number;
  /** Archived records too. Default false. */
  includeArchived?: boolean;
}

/** Which record a change applies to: its collection, and its owner when the change is a visitor's. */
export interface RecordMatch {
  collection: string;
  /**
   * The record must be owned by this visitor account. Required: a store refuses a change or an
   * archive that names no owner, so no call can reach every owner's records (security review of A1).
   */
  owner: string;
}

export interface RecordChange {
  /** The record's non-personal fields, whole (not a patch). */
  data: Record<string, FieldValue>;
  /** Its personal fields, sealed, whole; null when there are none. */
  pii: Sealed | null;
  /** As NewRecord.oneFor, for the record as changed. */
  oneFor?: Record<string, FieldValue> | null;
  /**
   * What the record held when the caller read it. A store changes the record only while it still
   * holds exactly this, so a change made in between is never undone; otherwise nothing matches.
   */
  was?: Pick<StoredRecord, "data" | "pii">;
}

export class RecordQueryError extends Error {
  override name = "RecordQueryError";
}

const COLLECTION_NAME = /^[a-z][a-z0-9-]{0,63}$/;
/** Whether a name is a collection name (CollectionData.name): lowercase letters, digits, and dashes. */
export const isCollectionName = (name: unknown): name is string => typeof name === "string" && COLLECTION_NAME.test(name);

/** Refuses a record query a store should not run, as fix instructions. Every RecordStore calls it. */
export function checkRecordQuery(q: RecordQuery, max = 500): void {
  if (!isCollectionName(q.collection))
    throw new RecordQueryError(`Collection name ${JSON.stringify(q.collection)} is not valid: lowercase letters, digits, and dashes.`);
  if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > max)
    throw new RecordQueryError(`limit must be a whole number from 1 to ${max}, got ${q.limit}.`);
  if (q.owner !== undefined && (typeof q.owner !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(q.owner)))
    throw new RecordQueryError("owner must be an account id.");
  if (q.cursor !== undefined && q.cursor !== null && (typeof q.cursor !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(q.cursor)))
    throw new RecordQueryError("cursor must be the id of the last record of the page before.");
  const where = Object.entries(q.where ?? {});
  if (where.length > RECORD_WHERE_MAX) throw new RecordQueryError(`Match on at most ${RECORD_WHERE_MAX} fields.`);
  for (const [k, v] of where) {
    if (!FIELD_NAME.test(k)) throw new RecordQueryError(`"${k.slice(0, 40)}" is not a field name.`);
    const okValue = typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 2000);
    if (!okValue)
      throw new RecordQueryError(`Field "${k}" is matched by a string (at most 2000 characters), a finite number, or true/false.`);
  }
}

export interface RecordStore {
  /**
   * Stores a record and its jobs in one transaction, once per idempotency key; created is false for a
   * repeat. With oneFor, of two calls at once for the same values one stores and the other gets
   * RecordTakenError.
   */
  insertRecord(record: NewRecord): Promise<{ id: string; created: boolean }>;
  /** Records of a collection, newest first, without archived ones unless asked. */
  listRecords(projectId: Id, query: RecordQuery): Promise<StoredRecord[]>;
  /** One record by id, or null. Archived records are returned too (archivedAt says so). */
  getRecord(projectId: Id, id: string): Promise<StoredRecord | null>;
  /**
   * Replaces a record's fields when it matches (collection, owner) and is not archived, and sets
   * updatedAt. Returns the record as stored, or null when no record matched, or it no longer holds
   * change.was. RecordTakenError as insertRecord's, only for a record that still holds change.was.
   */
  updateRecord(projectId: Id, id: string, match: RecordMatch, change: RecordChange): Promise<StoredRecord | null>;
  /** Archives a record that matches and is not archived yet. True when this call archived it. */
  archiveRecord(projectId: Id, id: string, match: RecordMatch): Promise<boolean>;
}

/**
 * The transactional outbox (BUILD_PLAN M3-3; invariant I6). A record's delivery jobs are written
 * in the same transaction as the record, then delivered at least once by a worker that leases
 * them: claiming a job moves its next attempt past the lease, so a worker that stops mid-delivery
 * leaves the job to be claimed again once the lease runs out. The worker claims a batch without
 * counting (count: false), and startJob counts each attempt as its delivery starts, so a job that
 * waited behind a slow one has used none. The job id is the idempotency key a delivery passes on,
 * so a receiver can drop a repeat.
 */
export type JobStatus = "pending" | "sent" | "failed" | "dead";

export interface OutboxJob {
  id: string;
  projectId: Id;
  recordId: string | null;
  kind: string;
  payload: Record<string, string>;
  status: JobStatus;
  /** Attempts counted so far (at the start of a delivery, or by a counted claim), including one in progress. */
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
}

export interface OutboxStore {
  /**
   * Writes one job that belongs to no record (M4-5): the daily digest and urgent notices. It is due
   * now. The payload must hold no personal data; the digest's payloads hold ids, intents with
   * contacts removed, summaries, and links. At most 64 KB of payload.
   */
  enqueue(projectId: Id, kind: string, payload: Record<string, string>): Promise<string>;
  /**
   * Leases up to limit due jobs (pending or failed, next attempt at or before the store's clock),
   * jobs with no attempt before retries, each oldest first. Each claimed job has its next attempt at
   * now + leaseMs, and attempts + 1 unless count is false: then its attempts stay as they were
   * until startJob.
   * Concurrent claims never return the same job.
   */
  claimJobs(projectId: Id, query: { limit: number; leaseMs: number; count?: boolean }): Promise<OutboxJob[]>;
  /**
   * Starts a delivery of a job claimed with count: false: attempts + 1, and a new lease of leaseMs
   * from now, in one step. Returns the job as started, or null if the claim is stale (another claim
   * took the job since, or it was finished): then it must not be delivered. One claim starts a job
   * at most once.
   */
  startJob(projectId: Id, claimed: Pick<OutboxJob, "id" | "attempts" | "nextAttemptAt">, leaseMs: number): Promise<OutboxJob | null>;
  /** Marks a job sent. False if the claim is stale: another attempt was counted since. */
  completeJob(projectId: Id, id: string, attempt: number): Promise<boolean>;
  /** Records a failed attempt: failed, due again at nextAttemptAt, or dead. False if the claim is stale. */
  failJob(projectId: Id, id: string, attempt: number, outcome: { dead: boolean; nextAttemptAt: Date; error: string }): Promise<boolean>;
  /** Jobs, newest first, optionally of one status. */
  listJobs(projectId: Id, query: { status?: JobStatus; kind?: string; limit: number }): Promise<OutboxJob[]>;
  /** Puts a dead job back to pending, due now; attempts start again from 0. False if it is not dead. */
  retryJob(projectId: Id, id: string): Promise<boolean>;
}

/** A visitor's form in progress (save and resume), kept on the server; the browser holds only its id. */
export interface FormDraft {
  id: string;
  projectId: Id;
  formId: Id;
  /** The version the visitor opened the form at. */
  version: string;
  step: string;
  /** Steps visited, for Back. */
  history: string[];
  answers: Answers;
  /** At rest, the answers are sealed here and answers is empty (they can hold personal data). */
  sealed?: Sealed;
  /** Field name to message, from the last attempt. */
  errors: Record<string, string>;
  notice: "saved" | "changed" | "done" | null;
  idempotencyKey: string;
  createdAt: string;
  expiresAt: string;
}

export interface DraftStore {
  getDraft(projectId: Id, id: string): Promise<FormDraft | null>;
  putDraft(draft: FormDraft): Promise<void>;
  deleteDraft(projectId: Id, id: string): Promise<void>;
}

/* ------------------------------------------------------------------------------------------ */
/* Forms on pages                                                                             */
/* ------------------------------------------------------------------------------------------ */

/** The component that places a form on a page: { "form": "<form node id>" }. */
export const FORM_COMPONENT = "form@1";

/** Every form a tree places, with the instance that places it. */
export function formRefs(
  slots:
    | Readonly<
        Record<string, readonly { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, unknown[]> }[]>
      >
    | undefined,
): { instanceId: string; formId: string; set: string[]; own: boolean }[] {
  const out: ReturnType<typeof formRefs> = [];
  const visit = (list: readonly unknown[]) => {
    for (const raw of list) {
      const inst = raw as { id: string; component: string; props: Record<string, unknown>; slots?: Record<string, unknown[]> };
      if (inst.component === FORM_COMPONENT && typeof inst.props.form === "string")
        out.push({
          instanceId: inst.id,
          formId: inst.props.form,
          set: Object.keys((inst.props.set as object | undefined) ?? {}),
          own: inst.props.owner !== undefined || inst.props.record !== undefined,
        });
      for (const children of Object.values(inst.slots ?? {})) visit(children);
    }
  };
  for (const list of Object.values(slots ?? {})) visit(list);
  return out;
}

/** A page instance that places a form the version does not have, or sets a field its form does not ask for. */
export function missingForms(pageId: Id, slots: Parameters<typeof formRefs>[0], forms: ReadonlyMap<Id, FormData>): Finding[] {
  return formRefs(slots).flatMap((r) => {
    const finding = (code: string, message: string): Finding => ({
      level: "error",
      step: "structural",
      code,
      message: `Instance "${r.instanceId}" ${message}`,
      nodeId: pageId,
      instanceId: r.instanceId,
    });
    const form = forms.get(r.formId);
    if (!form)
      return [
        finding(
          "form.unknown",
          `places form "${r.formId}", which is not a valid form in this version. Create it, or point "form" at an existing one.`,
        ),
      ];
    if (r.set.length && !r.own)
      return [finding("form.set", `has "set", which works only on a customer's own record. Add "owner": "visitor", or remove "set".`)];
    const asked = new Set(form.steps.flatMap((s) => s.fields.map((f) => f.field)));
    return r.set
      .filter((f) => !asked.has(f))
      .map((f) =>
        finding("form.set", `sets "${f}", which form "${r.formId}" does not ask for. Add the field to the form; the page fills it in.`),
      );
  });
}

/* ------------------------------------------------------------------------------------------ */
/* What a form shows                                                                          */
/* ------------------------------------------------------------------------------------------ */

export interface FieldView {
  name: string;
  label: string;
  type: FieldSpec["type"];
  required: boolean;
  help?: string;
  placeholder?: string;
  /** What the visitor typed, to show again. */
  value: string;
  error?: string;
  options?: { value: string; label: string }[];
  /** The page fills it in, so it is sent with the form and not shown. */
  fixed?: boolean;
}

export interface FormView {
  formId: Id;
  /** Where the form posts. */
  action: string;
  title?: string;
  /** The version the form was opened at; sent back so the grace window can apply. */
  version: string;
  /** The idempotency key for this visitor's submission. */
  key: string;
  step: { id: string; title?: string; description?: string; number: number };
  first: boolean;
  /** The last step on the current path: it shows consent and Submit. */
  final: boolean;
  fields: FieldView[];
  consent?: { text: string; required: boolean; error?: string };
  /** Boxes that let the visitor's details go to a connected site too: posted as `name`, and never required. */
  passOn?: { name: string; site: string; text: string }[];
  submitLabel: string;
  notice: "saved" | "changed" | null;
  done: { message: string } | null;
}
