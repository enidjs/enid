/**
 * Records an app can use (Track A, A1; SPEC §5; SECURITY-MODEL T-41, T-42).
 *
 * A signed-in visitor (an Enid Auth customer account) creates records they own, and reads,
 * changes and archives only those, in collections whose access rule allows it:
 *
 *   { "name": "todos", "fields": {...}, "access": { "visitor": { "create": "own", "read": "own", "update": "own", "archive": "own" } } }
 *
 * Every operation is decided through decide() each time (rule 3):
 * - the collection is read from the published graph, and its rule for the operation ("own" or
 *   "none", default "none") is computed here, never taken from a caller;
 * - the visitor's live context comes from the policy provider (a revoked session or a disabled
 *   account is refused), and the collection's rule grants records.own.read or records.own.write
 *   for this decision only, which decide() allows only for a visitor and only where the rule
 *   says "own";
 * - which records are theirs is enforced twice: every store call names the visitor as owner, so a
 *   query cannot return or change another visitor's record, and what comes back is checked again.
 *
 * Personal fields are sealed as a form seals them, and opened only for the visitor who owns the
 * record. Writes and refusals are audited, never with values. Records are visitor input: data,
 * never instructions (rule 9).
 */
import {
  buildForms,
  decide,
  heldValues,
  isPersonal,
  parseAnswer,
  isRecordTaken,
  startingValues,
  takenMessage,
  visitorAccess,
  type ActorRef,
  type AuditEvent,
  type Capability,
  type Classification,
  type CollectionData,
  type FieldSpec,
  type FieldValue,
  type GraphScanner,
  type Id,
  type PolicyContextProvider,
  type RecordOp,
  type RecordStore,
  type Sealed,
  type StoredRecord,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { KeyError, open, recordContext, seal, type KeyProvider } from "./keys";
import { tokenGuard } from "./policy";

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9_-]{16,64}$/;

/** How often a change is tried again when the record changed under it. */
const UPDATE_TRIES = 5;

export class AppRecordsError extends Error {
  override name = "AppRecordsError";
  constructor(
    /** 400: the caller's input; 403: a field only staff set; 404: no such collection; 409: another record has it, or it kept changing; 429: too many new records; 503: no key for personal fields. */
    readonly status: 400 | 403 | 404 | 409 | 429 | 503,
    message: string,
  ) {
    super(message);
  }
}

/** A visitor's own record: every field, personal ones opened (they are the owner). */
export interface OwnRecord {
  id: string;
  collection: string;
  fields: Record<string, FieldValue>;
  /** "unreadable": the key that sealed its personal fields is not available. */
  personal: "opened" | "unreadable" | "none";
  createdAt: string;
  updatedAt: string | null;
}

export interface AppRecordsDeps {
  records: RecordStore;
  /** Reads the published graph's collections. */
  storage: GraphScanner & { getPublishedVersion(projectId: Id, env: string): Promise<string | null> };
  policy: PolicyContextProvider;
  audit: (event: AuditEvent) => Promise<void>;
  /** Seals and opens personal fields. Without it, a write with personal fields is refused (503). */
  keys?: KeyProvider;
  now?: () => Date;
  /**
   * The most records one visitor may create in one collection in an hour (archived ones count).
   * Default 60. Read from the store, so it holds across processes.
   */
  createsPerHour?: number;
}

/** A visitor's new records per collection per hour, unless the deployment sets its own. */
export const DEFAULT_CREATES_PER_HOUR = 60;

/** Values sent for a record: field name to value, as JSON gives them (strings from an HTML form). */
export type RecordValues = Readonly<Record<string, unknown>>;

/** The key a visitor's record is stored under: SHA-256 of the owner and the key they sent, in hex. */
async function ownerKey(owner: string, key: string): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: { digest(a: string, d: Uint8Array): Promise<ArrayBuffer> } } }).crypto?.subtle;
  if (!subtle) throw new Error("Records need the Web Crypto API (globalThis.crypto.subtle). Run on Node 20+ or an edge runtime.");
  const digest = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(`visitor:${owner}|${key}`)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const capabilityFor = (op: RecordOp): Capability => (op === "read" ? "records.own.read" : "records.own.write");

/** One value as stored, or why not. Strings go through the same parser as a form's answers. */
function valueOf(spec: FieldSpec, raw: unknown, now: Date): { ok: true; value: FieldValue | undefined } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: undefined };
  if (spec.type === "boolean") {
    if (typeof raw === "boolean") return { ok: true, value: raw };
    if (raw === "on" || raw === "true") return { ok: true, value: true };
    if (raw === "" || raw === "false" || raw === "off") return { ok: true, value: false };
    return { ok: false, error: "Send true or false." };
  }
  const text = typeof raw === "number" && spec.type === "number" ? String(raw) : raw;
  if (typeof text !== "string") return { ok: false, error: "Send text." };
  return parseAnswer(spec, text, now);
}

export function appRecordsService(deps: AppRecordsDeps) {
  const now = deps.now ?? (() => new Date());
  const policy = tokenGuard(deps.policy);
  const sets = new Map<string, ReadonlyMap<string, CollectionData>>();

  /** The published collections by name. Versions never change, so each version's are cached. */
  async function collections(projectId: Id): Promise<ReadonlyMap<string, CollectionData>> {
    const version = await deps.storage.getPublishedVersion(projectId, "production");
    if (!version) return new Map();
    const key = `${projectId}:${version}`;
    let set = sets.get(key);
    if (!set) {
      const built = buildForms(await deps.storage.listNodes(projectId, version, ["collection"]));
      set = new Map([...built.collections.values()].map((c) => [c.data.name, c.data]));
      if (sets.size >= 50) sets.delete(sets.keys().next().value as string);
      sets.set(key, set);
    }
    return set;
  }

  /**
   * Decides one operation on a collection for a caller. Returns the collection and the visitor's
   * account id (the owner every store call names), or throws PolicyDeniedError, audited.
   */
  async function gate(projectId: Id, by: ActorRef, name: string, op: RecordOp, target?: string) {
    const collection = (await collections(projectId)).get(name);
    if (!collection) throw new AppRecordsError(404, `There is no published collection "${String(name).slice(0, 64)}".`);
    const rule = visitorAccess(collection, op);
    const capability = capabilityFor(op);
    const ctx = await policy.policyContext(projectId, by, READ);
    const decided = ctx
      ? decide({
          ...ctx,
          // The collection's rule grants the capability for this decision only; decide() checks the rule again.
          granted: rule === "own" ? [...ctx.granted, capability] : ctx.granted,
          capability,
          recordAccess: rule,
        })
      : { decision: "deny" as const, reason: "unknown_actor" };
    // An allow is only ever for a visitor with an account id; anything else is refused here too.
    const reason =
      decided.decision === "allow" && !(ctx?.actor.type === "visitor" && UUID.test(ctx.actor.id))
        ? "records_own_visitors_only"
        : decided.reason;
    if (decided.decision !== "allow" || reason !== decided.reason || !ctx) {
      await deps.audit({
        at: now().toISOString(),
        projectId,
        actor: { type: ctx?.actor.type ?? by.type, id: ctx?.actor.id ?? by.id },
        action: `records.${op}`,
        target: target ?? `collection:${collection.name}`,
        decision: "deny",
        reason,
      });
      throw new PolicyDeniedError(reason);
    }
    // Audited as who they are: the visitor's account, nothing the request carried.
    return { collection, owner: ctx.actor.id.toLowerCase(), actor: { type: "visitor" as const, id: ctx.actor.id }, reason };
  }

  /**
   * Refuses, audited, a value for a field only staff set. Nothing on this path is staff's: every
   * caller here is a visitor writing their own record. The audit names the fields, never a value.
   */
  async function refuseStaffFields(
    projectId: Id,
    collection: CollectionData,
    values: RecordValues,
    by: AuditEvent["actor"],
    op: RecordOp,
    target: string,
  ) {
    if (values === null || typeof values !== "object") return; // checked() says what to send
    const staffs = Object.keys(values).filter((f) => Object.hasOwn(collection.fields, f) && collection.fields[f]?.setBy === "staff");
    if (!staffs.length) return;
    await deps.audit({
      at: now().toISOString(),
      projectId,
      actor: by,
      action: `records.${op}`,
      target,
      decision: "deny",
      reason: `field_set_by_staff: ${staffs.join(", ")}`,
    });
    throw new AppRecordsError(
      403,
      `Only staff set ${staffs.map((f) => `"${f}"`).join(", ")} in "${collection.name}". Send the record without ${staffs.length > 1 ? "them" : "it"}.`,
    );
  }

  /** Values checked against the collection: known, current fields, each valid for its type. */
  function checked(
    collection: CollectionData,
    values: RecordValues,
    /** The record's values now. A day that has passed may stay as it is when the rest changes. */
    current: Record<string, FieldValue> = {},
  ): { data: Record<string, FieldValue>; personal: Record<string, FieldValue> } {
    if (values === null || typeof values !== "object" || Array.isArray(values))
      throw new AppRecordsError(400, "Send the record's fields as an object.");
    const data: Record<string, FieldValue> = {};
    const personal: Record<string, FieldValue> = {};
    const errors: string[] = [];
    for (const [field, raw] of Object.entries(values)) {
      const spec = Object.hasOwn(collection.fields, field) ? collection.fields[field] : undefined;
      if (!spec) {
        errors.push(`"${field.slice(0, 40)}" is not a field of "${collection.name}".`);
        continue;
      }
      if (spec.deprecated) {
        errors.push(`"${field}" is deprecated in "${collection.name}"; it is no longer written.`);
        continue;
      }
      const r =
        spec.type === "date" && typeof raw === "string" && current[field] === raw
          ? { ok: true as const, value: raw }
          : valueOf(spec, raw, now());
      if (!r.ok) errors.push(`${field}: ${r.error}`);
      else if (r.value !== undefined) (isPersonal(spec) ? personal : data)[field] = r.value;
    }
    if (errors.length) throw new AppRecordsError(400, errors.slice(0, 10).join(" "));
    return { data, personal };
  }

  /**
   * Refuses a reference to anything but a live record the caller owns and may read, decided as any
   * read of theirs is. Another customer's record, an archived one and a made-up id get one answer,
   * so it says nothing about which exist. A reference the record already has is not judged again.
   */
  async function checkReferences(
    projectId: Id,
    by: ActorRef,
    collection: CollectionData,
    sent: Record<string, FieldValue>,
    current: Record<string, FieldValue> = {},
  ): Promise<void> {
    for (const [field, value] of Object.entries(sent)) {
      const spec = collection.fields[field];
      if (spec?.type !== "reference" || current[field] === value) continue;
      const target = await gate(projectId, by, spec.collection, "read");
      const r = await deps.records.getRecord(projectId, String(value));
      if (!isOwn(r, target.collection.name, target.owner))
        throw new AppRecordsError(400, `${field}: You have no such record in "${spec.collection}". It may be archived.`);
    }
  }

  /** A store's write, with a refusal of values another record has told as the collection's own words. */
  async function orTaken<T>(collection: CollectionData, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (e) {
      if (isRecordTaken(e)) throw new AppRecordsError(409, takenMessage(collection));
      throw e;
    }
  }

  async function sealPersonal(
    projectId: Id,
    collection: string,
    idempotencyKey: string,
    personal: Record<string, FieldValue>,
  ): Promise<Sealed | null> {
    if (!Object.keys(personal).length) return null;
    try {
      if (!deps.keys) throw new KeyError("no key");
      return await seal(deps.keys, JSON.stringify(personal), recordContext(projectId, collection, idempotencyKey));
    } catch (e) {
      if (!(e instanceof KeyError)) throw e;
      throw new AppRecordsError(
        503,
        "This record has personal fields, and this site has no key to encrypt them, so nothing was stored. The site owner sets ENID_RECORDS_KEY.",
      );
    }
  }

  /** Opens a record for its owner. Personal fields that cannot be opened are left out, and it says so. */
  async function opened(projectId: Id, r: StoredRecord): Promise<{ record: OwnRecord; personal: Record<string, FieldValue> | null }> {
    let values: Record<string, FieldValue> | null = null;
    let personal: OwnRecord["personal"] = "none";
    if (r.pii) {
      try {
        if (!deps.keys) throw new KeyError("no key");
        values = JSON.parse(await open(deps.keys, r.pii, recordContext(projectId, r.collection, r.idempotencyKey))) as Record<
          string,
          FieldValue
        >;
        personal = "opened";
      } catch (e) {
        if (!(e instanceof KeyError)) throw e;
        personal = "unreadable";
      }
    }
    return {
      record: {
        id: r.id,
        collection: r.collection,
        fields: { ...r.data, ...(values ?? {}) },
        personal,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      },
      personal: values,
    };
  }

  /** The store's answer, checked again: the visitor's own live record of this collection, or nothing. */
  const isOwn = (r: StoredRecord | null, collection: string, owner: string): r is StoredRecord =>
    !!r && r.collection === collection && r.archivedAt === null && r.ownerAccountId?.toLowerCase() === owner;

  const auditWrite = (projectId: Id, actor: AuditEvent["actor"], op: RecordOp, target: string, reason: string) =>
    deps.audit({ at: now().toISOString(), projectId, actor, action: `records.${op}`, target, decision: "allow", reason });

  return {
    /** The caller's records of a collection, newest first; next is the cursor for the page after, or null. */
    async list(
      projectId: Id,
      by: ActorRef,
      query: { collection: string; where?: Record<string, FieldValue>; cursor?: string | null; limit?: number },
    ): Promise<{ records: OwnRecord[]; next: string | null }> {
      const limit = query.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw new AppRecordsError(400, "limit must be a whole number from 1 to 200.");
      const { collection, owner } = await gate(projectId, by, query.collection, "read");
      // Only non-personal fields can be matched: personal ones are sealed.
      for (const field of Object.keys(query.where ?? {})) {
        const spec = Object.hasOwn(collection.fields, field) ? collection.fields[field] : undefined;
        if (!spec) throw new AppRecordsError(400, `"${field.slice(0, 40)}" is not a field of "${collection.name}".`);
        if (isPersonal(spec)) throw new AppRecordsError(400, `"${field}" is personal, so it is sealed and cannot be matched.`);
      }
      if (query.cursor !== undefined && query.cursor !== null && !UUID.test(query.cursor)) return { records: [], next: null };
      const rows = await deps.records.listRecords(projectId, {
        collection: collection.name,
        owner,
        ...(query.where ? { where: query.where } : {}),
        cursor: query.cursor ?? null,
        limit: limit + 1,
      });
      const own = rows.filter((r) => isOwn(r, collection.name, owner));
      const page = own.slice(0, limit);
      const records = await Promise.all(page.map(async (r) => (await opened(projectId, r)).record));
      return { records, next: own.length > limit ? (page.at(-1)?.id ?? null) : null };
    },

    /** One of the caller's records, or null when there is none of theirs with this id. */
    async get(projectId: Id, by: ActorRef, query: { collection: string; id: string }): Promise<OwnRecord | null> {
      const { collection, owner } = await gate(projectId, by, query.collection, "read");
      if (!UUID.test(query.id)) return null;
      const r = await deps.records.getRecord(projectId, query.id);
      return isOwn(r, collection.name, owner) ? (await opened(projectId, r)).record : null;
    },

    /** Stores a record the caller owns. The same key stores it once; another visitor's key never finds it. */
    async create(
      projectId: Id,
      by: ActorRef,
      input: { collection: string; values: RecordValues; idempotencyKey: string },
    ): Promise<{ id: string; created: boolean }> {
      if (!KEY.test(input.idempotencyKey))
        throw new AppRecordsError(400, "idempotencyKey must be 16 to 64 characters of A-Z, a-z, 0-9, _ and -.");
      const { collection, owner, actor, reason } = await gate(projectId, by, input.collection, "create");
      await refuseStaffFields(projectId, collection, input.values, actor, "create", `collection:${collection.name}`);
      const { data: sent, personal } = checked(collection, input.values);
      await checkReferences(projectId, by, collection, { ...sent, ...personal });
      const data = { ...startingValues(collection), ...sent };
      // A per-visitor cap (security review of A1): the newest records this visitor made here, archived
      // too; if the cap-th newest is under an hour old, the hour is full.
      const cap = deps.createsPerHour ?? DEFAULT_CREATES_PER_HOUR;
      const recent = await deps.records.listRecords(projectId, { collection: collection.name, owner, includeArchived: true, limit: cap });
      const oldest = recent.length >= cap ? recent[cap - 1] : undefined;
      if (oldest && now().getTime() - Date.parse(oldest.createdAt) < 3_600_000) {
        await deps.audit({
          at: now().toISOString(),
          projectId,
          actor,
          action: "records.create",
          target: `collection:${collection.name}`,
          decision: "deny",
          reason: "create_limit",
        });
        throw new AppRecordsError(429, `You have added ${cap} records here in the last hour, the most allowed. Try again later.`);
      }
      // Stored under a key of this owner's own, so another visitor's key can never meet it: a repeat
      // finds only the same visitor's record, and no key reveals that someone else used it.
      const storeKey = await ownerKey(owner, input.idempotencyKey);
      const pii = await sealPersonal(projectId, collection.name, storeKey, personal);
      const at = now();
      const stored = await orTaken(collection, () =>
        deps.records.insertRecord({
          projectId,
          collection: collection.name,
          data,
          pii,
          consent: null,
          source: "app",
          idempotencyKey: storeKey,
          deleteAfter: collection.retentionDays ? new Date(at.getTime() + collection.retentionDays * 86_400_000).toISOString() : null,
          jobs: [],
          ownerAccountId: owner,
          oneFor: heldValues(collection, data),
        }),
      );
      if (stored.created) await auditWrite(projectId, actor, "create", `record:${stored.id}`, reason);
      return stored;
    },

    /**
     * Changes fields of one of the caller's records. Fields not sent keep their values; a field
     * sent empty is cleared. Returns the record as it is now, or null when there is none of theirs.
     */
    async update(projectId: Id, by: ActorRef, input: { collection: string; id: string; values: RecordValues }): Promise<OwnRecord | null> {
      const target = `record:${String(input.id).slice(0, 64)}`;
      const { collection, owner, actor, reason } = await gate(projectId, by, input.collection, "update", target);
      if (!UUID.test(input.id)) return null;
      // Something else may change the record between the read and the write (staff, or the same
      // customer in another tab). That change is kept: the record is read, checked and merged again.
      for (let tries = 0; tries < UPDATE_TRIES; tries++) {
        const before = await deps.records.getRecord(projectId, input.id);
        if (!isOwn(before, collection.name, owner)) return null;
        await refuseStaffFields(projectId, collection, input.values, actor, "update", target);
        const { data, personal } = checked(collection, input.values, before.data);
        const current = await opened(projectId, before);
        if (before.pii && current.record.personal !== "opened")
          throw new AppRecordsError(503, "This record's personal fields cannot be opened with this site's keys, so it cannot be changed.");
        const sent = new Set(Object.keys(input.values));
        const merge = (old: Record<string, FieldValue>, next: Record<string, FieldValue>) => {
          const out: Record<string, FieldValue> = {};
          for (const [k, v] of Object.entries(old)) if (!sent.has(k)) out[k] = v;
          return { ...out, ...next };
        };
        const pii = await sealPersonal(projectId, collection.name, before.idempotencyKey, merge(current.personal ?? {}, personal));
        await checkReferences(projectId, by, collection, { ...data, ...personal }, { ...before.data, ...(current.personal ?? {}) });
        const merged = merge(before.data, data);
        const held = heldValues(collection, merged);
        // Held only when this change moves it: a record stored before the rule can still change the rest.
        const moves = held !== null && Object.entries(held).some(([k, v]) => before.data[k] !== v);
        const after = await orTaken(collection, () =>
          deps.records.updateRecord(
            projectId,
            input.id,
            { collection: collection.name, owner },
            { data: merged, pii, oneFor: moves ? held : null, was: { data: before.data, pii: before.pii } },
          ),
        );
        if (!isOwn(after, collection.name, owner)) continue;
        await auditWrite(projectId, actor, "update", `record:${after.id}`, reason);
        return (await opened(projectId, after)).record;
      }
      throw new AppRecordsError(409, "This record was being changed at the same moment, so your change was not stored. Try again.");
    },

    /** Archives one of the caller's records (a soft delete). False when there is none of theirs to archive. */
    async archive(projectId: Id, by: ActorRef, input: { collection: string; id: string }): Promise<{ archived: boolean }> {
      const target = `record:${String(input.id).slice(0, 64)}`;
      const { collection, owner, actor, reason } = await gate(projectId, by, input.collection, "archive", target);
      if (!UUID.test(input.id)) return { archived: false };
      const archived = await deps.records.archiveRecord(projectId, input.id, { collection: collection.name, owner });
      if (archived) await auditWrite(projectId, actor, "archive", `record:${input.id.toLowerCase()}`, reason);
      return { archived };
    },

    /** The published collection's definition (its fields and labels, no records), for a page that shows records. Null if there is none. */
    async collection(projectId: Id, name: string): Promise<CollectionData | null> {
      return (await collections(projectId)).get(name) ?? null;
    },

    /** The published collection's rule for each operation, for a page deciding what to offer. Null if there is none. */
    async access(projectId: Id, name: string): Promise<Record<RecordOp, "own" | "none"> | null> {
      const c = (await collections(projectId)).get(name);
      if (!c) return null;
      return {
        create: visitorAccess(c, "create"),
        read: visitorAccess(c, "read"),
        update: visitorAccess(c, "update"),
        archive: visitorAccess(c, "archive"),
      };
    },
  };
}

export type AppRecordsService = ReturnType<typeof appRecordsService>;
