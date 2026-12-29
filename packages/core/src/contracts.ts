/**
 * Enid core contracts — draft 0.1
 *
 * Location: packages/core/src/contracts.ts
 *
 * Rules for this file (enforced in CI, see AGENTS.md):
 *   - Host-agnostic. No imports from next, react-dom, node:*, or any storage driver.
 *   - Every externally visible shape has a Zod schema. Parse at every trust boundary.
 *   - Unknown keys are rejected (.strict()). Strict over lenient.
 *
 * The reference implementations at the bottom (classify, conflicts, decide) are small on
 * purpose: they are the security-critical logic, and they are covered by contracts.test.ts.
 */
import type { ActionMaintenance } from "./maintenance";
import type { ConnectedSites, SharedConsent } from "./network";
import { z } from "zod";

/* ------------------------------------------------------------------------------------------ */
/* Identifiers                                                                                */
/* ------------------------------------------------------------------------------------------ */

/** Stable id for nodes, instances, actions, agents. Never positional. */
export const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:\-/]*$/);
export type Id = z.infer<typeof Id>;

export const VersionId = z.string().min(1).max(64);
export type VersionId = z.infer<typeof VersionId>;

/* ------------------------------------------------------------------------------------------ */
/* Actors and trust                                                                           */
/* ------------------------------------------------------------------------------------------ */

export const Role = z.enum(["owner", "admin", "editor", "viewer"]);
export type Role = z.infer<typeof Role>;

/**
 * Who is acting. "app" is another application calling over a link. "visitor" is one of the app's
 * own customers with an account (Enid Auth, design §1): a person, but never staff, so no path that
 * trusts "user" can be reached by one, and decide() refuses them every write (plan P5).
 * "delegate" is an outside agent acting for one person, through a connection that person made
 * (R1-2): its id is the connection's, and `for` names the person. It holds no more than they do,
 * and every change it proposes waits for a person.
 */
export const ActorType = z.enum(["user", "agent", "external-agent", "app", "system", "visitor", "delegate"]);
export type ActorType = z.infer<typeof ActorType>;

/** Trust tier of a caller arriving from outside the app. */
export const TrustTier = z.enum(["anonymous", "identified", "linked"]);
export type TrustTier = z.infer<typeof TrustTier>;

export const Actor = z
  .object({
    type: ActorType,
    id: Id,
    role: Role.optional(), // users only
    tier: TrustTier.optional(), // external-agent and app only
    runId: Id.optional(), // agents only: the run this action belongs to
    /** Delegates only: the person the agent acts for, with their role now. */
    for: z
      .object({ type: z.literal("user"), id: Id, role: Role.optional() })
      .strict()
      .optional(),
  })
  .strict()
  .refine((a) => a.type === "delegate" || a.for === undefined, {
    message: "Only a connected agent (delegate) acts for someone. Leave out `for`.",
    path: ["for"],
  });
export type Actor = z.infer<typeof Actor>;

/** Who may call an action from outside the app. Default is "private". */
export const Exposure = z.enum(["private", "anonymous", "identified", "linked"]);
export type Exposure = z.infer<typeof Exposure>;

/** Autonomy an agent has earned for a class of change. Starts at L1 on a new site. */
export const AutonomyLevel = z.enum(["L0", "L1", "L2", "L3"]);
export type AutonomyLevel = z.infer<typeof AutonomyLevel>;

/* ------------------------------------------------------------------------------------------ */
/* Capabilities                                                                               */
/* ------------------------------------------------------------------------------------------ */

export const CAPABILITIES = [
  "graph.read",
  "pages.write",
  "data.read",
  "data.write",
  // Create one record through a published form (M3-2). No role grants it; a published form grants
  // it to the visitor submitting it. It does not change the app, so it is not a write capability.
  "records.create",
  // A signed-in visitor's own records (records.own.*): read, or create, change and archive. No role
  // grants them. A collection's access rule grants them, per operation, to the visitor who owns the
  // records, and decide() checks that rule again; staff read records with data.read and leads.read.
  "records.own.read",
  "records.own.write",
  "leads.read",
  "logic.write",
  "components.write",
  "modules.write",
  "publish",
  "rollback",
  "analytics.read",
  "net.fetch",
  "secrets.use",
  "links.manage",
  "agents.manage",
  "policy.manage",
  // Write to the calling agent's own memory (M4-15). An agent's capability, never a person's: no
  // role grants it, decide() allows it to agents only, and a run holds it only when its install
  // has memory on. It changes nothing of the app, so it is not a write capability; a tainted run
  // keeps it, and what it writes is marked tainted.
  "memory.write",
  // A connector's operations (Track B1): backend.read calls its read operations, backend.write its
  // write and delete operations. No role holds them, and nothing is granted them by default: an
  // owner grants them per operation, as scopes. A write is a change to a system Enid does not own,
  // so decide() holds an agent's or an outside caller's for a person. A tainted run loses
  // backend.write; it keeps backend.read, which the connector runtime limits per operation.
  "backend.read",
  "backend.write",
] as const;
export const Capability = z.enum(CAPABILITIES);
export type Capability = z.infer<typeof Capability>;

/**
 * A set of names no code can change after it is made, or make answer differently. A plain Set
 * typed ReadonlySet still has delete, add, and clear at run time, and freezing a Set does not stop
 * them (they work on its internal slots). So this is a frozen view with no way to reach them, and
 * its membership test depends on nothing another module can patch: has() is the `in` operator on
 * a frozen object with no prototype (replacing Set.prototype.has, Object.hasOwn, or
 * Array.prototype.includes, or adding a key to Object.prototype, does not change its answer), and
 * size is a frozen array's length. Iteration and the newer read-only methods (union, isSubsetOf,
 * ..., where the runtime has them) use the built-ins, so a patched built-in could change what they
 * report, never what has() decides; each returns a copy or a boolean, and none hands out the
 * inner Set.
 */
function sealedSet<T extends string>(items: readonly T[]): ReadonlySet<T> {
  const list: readonly T[] = Object.freeze([...new Set(items)]);
  const members: Readonly<Record<string, true>> = Object.create(null) as Record<string, true>;
  for (const v of list) (members as Record<string, true>)[v] = true;
  Object.freeze(members);
  const probe = new Set<T>();
  const view: Record<PropertyKey, unknown> = {
    has: (value: unknown) => typeof value === "string" && value in members,
    size: list.length,
    forEach(fn: (value: T, key: T, set: ReadonlySet<T>) => void, thisArg?: unknown) {
      for (let i = 0; i < list.length; i++) fn.call(thisArg, list[i] as T, list[i] as T, sealed);
    },
    entries: () => new Set(list).entries(),
    keys: () => new Set(list).keys(),
    values: () => new Set(list).values(),
    [Symbol.iterator]: () => new Set(list).values(),
    [Symbol.toStringTag]: "SealedSet",
    toJSON: () => [...list],
  };
  for (const name of ["union", "intersection", "difference", "symmetricDifference", "isSubsetOf", "isSupersetOf", "isDisjointFrom"]) {
    const method = (probe as unknown as Record<string, unknown>)[name];
    if (typeof method === "function") view[name] = (other: unknown) => (method as (o: unknown) => unknown).call(new Set(list), other);
  }
  const sealed = Object.freeze(view) as unknown as ReadonlySet<T>;
  return sealed;
}

/**
 * Capabilities a run loses the moment it reads untrusted content
 * (lead text, imported pages, another agent's message, crawled sites).
 * See SECURITY-MODEL.md, rule R-TAINT. Sealed: no code in the process can take one out.
 */
export const TAINT_REVOKED: ReadonlySet<Capability> = sealedSet<Capability>([
  "publish",
  "rollback",
  "net.fetch",
  "secrets.use",
  "links.manage",
  "agents.manage",
  "policy.manage",
  "modules.write",
  "backend.write",
]);

/* ------------------------------------------------------------------------------------------ */
/* Graph                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export const NodeType = z.enum([
  "route",
  "page",
  "redirect",
  "asset",
  "fact",
  "theme",
  "collection",
  "form",
  "tool",
  "rule",
  "action", // declarative action composed from existing actions
  "component", // composite component: a tree of primitives stored as data
  "module", // code module loaded into an isolate (rung 6)
  "agent",
  "policy",
  "link",
  "testimonial", // cites a record whose words a person gave to be published (M3-14); holds no text
]);
export type NodeType = z.infer<typeof NodeType>;

/** One component instance inside a page or composite tree. */
export interface Instance {
  id: Id;
  component: string; // "marketing.hero@1"
  props: Record<string, unknown>;
  slots?: Record<string, Instance[]>;
}
export const Instance: z.ZodType<Instance> = z.lazy(() =>
  z
    .object({
      id: Id,
      component: z.string().regex(/^[a-z0-9][a-z0-9.\-]*@\d+$/),
      props: z.record(z.string(), z.unknown()),
      slots: z.record(z.string(), z.array(Instance)).optional(),
    })
    .strict(),
);

/* ------------------------------------------------------------------------------------------ */
/* Operations and change sets                                                                 */
/* ------------------------------------------------------------------------------------------ */

const JsonPath = z.array(z.union([z.string().min(1).max(128), z.number().int().nonnegative()])).max(16);

export const Operation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("createNode"), nodeId: Id, type: NodeType, data: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ op: z.literal("deleteNode"), nodeId: Id }).strict(),
  z.object({ op: z.literal("setField"), nodeId: Id, path: JsonPath, value: z.unknown() }).strict(),
  z
    .object({
      op: z.literal("addInstance"),
      nodeId: Id,
      parentId: Id.nullable(),
      slot: z.string().min(1).max(64),
      index: z.number().int().nonnegative(),
      instance: Instance,
    })
    .strict(),
  z.object({ op: z.literal("removeInstance"), nodeId: Id, instanceId: Id }).strict(),
  z
    .object({
      op: z.literal("moveInstance"),
      nodeId: Id,
      instanceId: Id,
      parentId: Id.nullable(),
      slot: z.string().min(1).max(64),
      index: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ op: z.literal("setProp"), nodeId: Id, instanceId: Id, prop: z.string().min(1).max(128), value: z.unknown() }).strict(),
]);
export type Operation = z.infer<typeof Operation>;

/** Rung of the live ladder. 7 (the host) is never a change set; it is a deploy. */
export const Rung = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6)]);
export type Rung = z.infer<typeof Rung>;

export const RiskClass = z.enum(["content", "structure", "data", "logic", "code", "security"]);
export type RiskClass = z.infer<typeof RiskClass>;

export const ChangeSetStatus = z.enum([
  "proposed",
  "validated",
  "invalid",
  "awaiting_approval",
  "approved",
  "rejected",
  "published",
  "rolled_back",
  "conflict",
]);
export type ChangeSetStatus = z.infer<typeof ChangeSetStatus>;

export const ChangeSet = z
  .object({
    id: Id,
    projectId: Id,
    baseVersion: VersionId,
    actor: Actor,
    intent: z.string().min(1).max(500),
    ops: z.array(Operation).min(1).max(500),
    status: ChangeSetStatus,
    createdAt: z.string(),
  })
  .strict();
export type ChangeSet = z.infer<typeof ChangeSet>;

/** Computed by the platform from the operations. Never supplied by the author. */
export interface Classification {
  rung: Rung;
  riskClass: RiskClass;
  destructive: boolean;
  routing: boolean; // creates or deletes a page, route, or redirect
  touched: string[]; // conflict keys
  /**
   * Metadata, alt text, and internal-link fixes only (SPEC §9, L2). Computed by classify(), never
   * supplied: absent means false.
   */
  lowRisk?: boolean;
}

export const Finding = z
  .object({
    level: z.enum(["error", "warning"]),
    step: z.enum(["structural", "quality", "policy", "model_review"]),
    code: z.string(),
    message: z.string(), // written as a fix instruction
    nodeId: Id.optional(),
    instanceId: Id.optional(),
  })
  .strict();
export type Finding = z.infer<typeof Finding>;

/* ------------------------------------------------------------------------------------------ */
/* Components, actions, agents                                                                */
/* ------------------------------------------------------------------------------------------ */

export interface ComponentDef<P> {
  id: string; // "marketing.hero"
  version: number;
  props: z.ZodType<P>;
  /** Named slots this component accepts. An instance using any other slot fails validation. */
  slots?: readonly string[];
  /**
   * Returns a renderable node. Typed as unknown so core stays free of React.
   * slots holds each slot's rendered children, keyed by slot name.
   */
  render: (props: P, slots: Readonly<Record<string, unknown>>) => unknown;
  migrate?: (fromVersion: number, props: unknown) => P;
}
export const defineComponent = <P>(def: ComponentDef<P>): ComponentDef<P> => def;

export interface ActionContext {
  actor: Actor;
  /**
   * The caller as the services need it: who, and the operator token or signed-in session they
   * acted through, if any. Pass this (not actor) to the change-set and version services, so the
   * token's scopes still apply and the session is re-read on each decision.
   */
  principal: { type: ActorType; id: Id; token?: Id; session?: Id; runId?: Id };
  projectId: Id;
  idempotencyKey: string;
  /** True once this run has read untrusted content. */
  tainted: boolean;
  /**
   * Call before returning content that is marked tainted (a node revision from a tainted change
   * set, M4-2): the calling run is tainted before the result reaches it. Present when an agent run
   * calls the action.
   */
  readTainted?: () => Promise<void>;
  /**
   * Proposes a change set as this run's caller (the principal, never the action or the system).
   * It is validated, classified, authorized by decide() for that caller, and audited, exactly as
   * one sent to the operator API. It never publishes: publishing is a separate decision. Present
   * when the host gives the action runner its change-set service (createEnidApp does).
   */
  propose?: (change: {
    intent: string;
    ops: Operation[];
    evidence?: unknown[];
  }) => Promise<{ id: Id; status: ChangeSetStatus; findings: Finding[]; dryRun?: true }>;
  /**
   * True in a dry run (M4-3, E14, T-09): propose validates, classifies, and decides as it would,
   * and returns the status the change would get, but stores nothing: no change set, no version.
   */
  dryRun?: boolean;
  /**
   * For a referral from a connected site (M4-10): the record of consent that came with it, checked
   * for its shape and signed for by that site. Absent for every other call.
   */
  consent?: SharedConsent;
  /**
   * Asks connected sites (M4-10), as this site and never as the caller. Absent when the caller is
   * itself another site: a connection is not passed on.
   */
  sites?: ConnectedSites;
}

export interface ActionDef<I, O> {
  id: string; // "leads.refer"
  description: string;
  input: z.ZodType<I>;
  output?: z.ZodType<O>;
  /** Capability the caller must hold. */
  requires: Capability;
  /** Default "private". Anything else publishes the action at the front door. */
  expose?: Exposure;
  /** The shared format it speaks, e.g. "network/lead@1". Set by sharedAction (network.ts). */
  schema?: string;
  /** Data classes this action may return or accept across a link. */
  dataClasses?: DataClass[];
  /** Service objectives (M3-11), measured from per-action telemetry. Required when exposed. */
  objectives?: { p95Ms: number; errorRate: number };
  /** The API Monitor calls the action with this input on every run (M3-11). Only for actions safe to repeat. */
  monitor?: { input: I };
  /**
   * Declares the output trusted although its schema holds free text (M4-2). Without it an action
   * is untrusted unless its output schema holds no free text, and calling it taints the run. Needs
   * review: it must return only text people of this site wrote, with tainted text reported through
   * ctx.readTainted.
   */
  trusted?: true;
  /**
   * Its output always goes back to a model in a data slot, even when it does not taint the run
   * (agent memory, M4-15): text a model wrote earlier is never put where instructions go.
   */
  dataSlot?: true;
  /**
   * What the API Maintenance agent may do when this action regresses (M4-13, SPEC §19.2): "none",
   * "propose" (the default: every proposal waits for a person, code goes to a pull request), or
   * "data" (data fixes publish under policy). Consequential semantics are never repaired either way.
   */
  maintenance?: ActionMaintenance;
  run: (args: { input: I; ctx: ActionContext }) => Promise<O> | O;
}
export const defineAction = <I, O>(def: ActionDef<I, O>): ActionDef<I, O> => def;

export const Trigger = z.discriminatedUnion("type", [
  z.object({ type: z.literal("manual") }).strict(),
  z.object({ type: z.literal("schedule"), cron: z.string().min(9).max(64) }).strict(),
  z.object({ type: z.literal("event"), name: z.string().min(1).max(128) }).strict(),
  z.object({ type: z.literal("threshold"), metric: z.string(), op: z.enum(["gt", "lt"]), value: z.number() }).strict(),
]);
export type Trigger = z.infer<typeof Trigger>;

export const AgentManifest = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9.\-]*$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    description: z.string().min(1).max(500),
    triggers: z.array(Trigger).min(1),
    capabilities: z.array(Capability).min(1),
    autonomy: z.object({ start: AutonomyLevel, max: AutonomyLevel }).strict(),
    limits: z
      .object({
        maxTurns: z.number().int().positive().max(100),
        maxToolCalls: z.number().int().positive().max(500),
        maxSeconds: z.number().int().positive().max(3600),
        maxConcurrency: z.number().int().positive().max(10),
      })
      .strict(),
    /** Egress allowlist. Empty means no outbound network. */
    egress: z.array(z.string()).max(50),
  })
  .strict();
export type AgentManifest = z.infer<typeof AgentManifest>;

/* ------------------------------------------------------------------------------------------ */
/* Connectivity                                                                               */
/* ------------------------------------------------------------------------------------------ */

export const DataClass = z.enum(["public", "business", "personal"]);
export type DataClass = z.infer<typeof DataClass>;

export const LinkGrant = z
  .object({
    id: Id,
    peer: z.string().min(1).max(255), // verified domain of the other app
    peerKeyId: z.string().min(1).max(128),
    scopes: z.array(z.string().min(1)).min(1).max(50), // action ids the peer may call
    dataClasses: z.array(DataClass).min(1),
    expiresAt: z.string(),
    status: z.enum(["requested", "active", "revoked", "expired"]),
  })
  .strict();
export type LinkGrant = z.infer<typeof LinkGrant>;

/** What the verifier extracts from an RFC 9421 signed request before policy runs. */
export const VerifiedRequest = z
  .object({
    keyId: z.string(),
    peer: z.string(),
    created: z.number().int(),
    expires: z.number().int(),
    nonce: z.string().min(16).max(128),
    action: z.string(),
    bodyDigestOk: z.literal(true),
  })
  .strict();
export type VerifiedRequest = z.infer<typeof VerifiedRequest>;

/* ------------------------------------------------------------------------------------------ */
/* Audit and cost                                                                             */
/* ------------------------------------------------------------------------------------------ */

export const AuditEvent = z
  .object({
    at: z.string(),
    projectId: Id,
    actor: Actor,
    action: z.string(),
    target: z.string().optional(),
    decision: z.enum(["allow", "deny", "require_approval"]),
    reason: z.string().optional(),
    changeSetId: Id.optional(),
    versionId: VersionId.optional(),
    runId: Id.optional(),
    inputHash: z.string().optional(), // hash only; never raw input
    costUsd: z.number().nonnegative().optional(),
    /** The idempotency key of the action call this entry records: it finds a call's decision exactly. */
    callKey: z
      .string()
      .regex(/^[A-Za-z0-9_.:-]{16,128}$/)
      .optional(),
  })
  .strict();
export type AuditEvent = z.infer<typeof AuditEvent>;

/** Cheapest reliable execution tier. 0–2 never call a model. */
export const CostTier = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
export type CostTier = z.infer<typeof CostTier>;

/* ------------------------------------------------------------------------------------------ */
/* Adapter interfaces (implemented outside core)                                              */
/* ------------------------------------------------------------------------------------------ */

export interface StorageAdapter {
  getPublishedVersion(projectId: Id, env: string): Promise<VersionId | null>;
  /** tainted: the node's revision came from a tainted change set (M4-2), so reading it taints a run. */
  readNode(projectId: Id, version: VersionId, nodeId: Id): Promise<{ type: NodeType; data: unknown; tainted: boolean } | null>;
  /**
   * Writes node revisions and a new immutable version, for a preview. It publishes nothing and
   * changes nothing on the change set: ChangeSetStore.publishChange is what puts a change set live.
   * The revisions carry the change set's taint mark (read from the stored change set, never passed in).
   */
  commit(projectId: Id, base: VersionId, changeSetId: Id, ops: Operation[]): Promise<VersionId>;
  /** Compare-and-swap. Returns false if the pointer moved or the project is frozen. */
  publish(projectId: Id, env: string, next: VersionId, expectedCurrent: VersionId | null): Promise<boolean>;
  /**
   * The change sets that make `current` differ from `base`, oldest first, with their conflict keys:
   * those published on the way from the versions' last common ancestor to `current`, and those on
   * the way to `base` that a rollback has undone. A preview is on neither way, so it never counts.
   */
  changeSetsSince(projectId: Id, base: VersionId, current: VersionId): Promise<{ id: Id; touched: string[] }[]>;
  appendAudit(event: AuditEvent): Promise<void>;
  /** Atomic. Returns false when the spend would exceed the hard cap. */
  trySpend(projectId: Id, scope: string, amountUsd: number): Promise<boolean>;
}

export interface HostAdapter {
  purgeTags(tags: string[]): Promise<void>;
  warm(paths: string[]): Promise<void>;
}

export interface SecretBroker {
  /** The secret value exists only inside fn. It must never be returned, logged, or sent to a model. */
  use<T>(ref: string, fn: (value: string) => Promise<T>): Promise<T>;
}

/* The ModelGateway (M4-1; SPEC §10): the only path to a model. ------------------------------- */

/** The most output tokens one call may ask for (thinking included). */
export const MAX_OUTPUT_TOKENS = 16_000;

/**
 * One turn of a model conversation. The developer's request is a user turn; the provider's reply
 * comes back as an assistant turn, kept verbatim (thinking blocks included); tool results are a
 * tool turn. Untrusted text (lead messages, imported pages, peer messages, model output read back)
 * never goes in system or text: it goes in untrusted, or is a tool result marked untrusted, and the
 * gateway puts it in a delimited data slot.
 */
export const ModelTurn = z.discriminatedUnion("role", [
  z
    .object({
      role: z.literal("user"),
      text: z.string().min(1).max(200_000),
      untrusted: z.array(z.string().max(200_000)).max(50).optional(),
      /**
       * Framework-supplied values that go in a data slot without tainting (an event's node id,
       * M4-15): short, and never read as instructions. Untrusted text goes in `untrusted`.
       */
      data: z.array(z.string().max(512)).max(4).optional(),
    })
    .strict(),
  z.object({ role: z.literal("assistant"), raw: z.unknown() }).strict(),
  z
    .object({
      role: z.literal("tool"),
      results: z
        .array(
          z
            .object({
              callId: z.string().min(1).max(128),
              value: z.unknown(),
              untrusted: z.boolean(),
              /**
               * Goes in a data slot although it does not taint (agent memory, M4-15): what it holds
               * is never read as instructions. Untrusted results go in a data slot anyway.
               */
              data: z.literal(true).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(50),
    })
    .strict(),
]);
export type ModelTurn = z.infer<typeof ModelTurn>;

/** A tool the model may ask for: an action, by id, with its input as JSON Schema. */
export const ToolSpec = z
  .object({ action: Id, description: z.string().min(1).max(2000), inputSchema: z.record(z.string(), z.unknown()) })
  .strict();
export type ToolSpec = z.infer<typeof ToolSpec>;

/** A tool call the model asked for, by action id. Its input is parsed with the action's own schema before it runs. */
export interface ModelToolCall {
  id: string;
  action: Id;
  input: unknown;
}

export interface ModelResult {
  model: string;
  text: string;
  toolCalls: ModelToolCall[];
  stop: "end" | "tool_use" | "max_tokens" | "refusal";
  usage: { tokensIn: number; tokensOut: number; costUsd: number };
  /** The provider's content blocks, to send back unchanged as the next assistant turn. */
  raw: unknown;
}

/** What a model call is charged to: the run's meter. It reserves the worst case, then settles. */
export interface ModelBudget {
  reserve(usd: number): Promise<{ readonly id: string; readonly usd: number }>;
  settle(reservation: { readonly id: string; readonly usd: number }, actualUsd: number): Promise<void>;
  /**
   * Records what a call used. usd is its whole cost. overReservedUsd is the part beyond its
   * reservation (the worst case was wrong): charged now, as usage that already happened, and a
   * budget that refuses it stops the run.
   */
  chargeModel(call: { model: string; tokensIn: number; tokensOut: number; usd: number; overReservedUsd?: number }): Promise<void>;
}

/**
 * The run a call belongs to. A call with untrusted content taints it, for the rest of the run.
 * taint() resolves once the taint is recorded where decide() reads it; the gateway sends nothing
 * before then.
 */
export interface ModelRun {
  readonly runId: string;
  readonly budget: ModelBudget;
  taint(): Promise<void>;
}

export interface ModelRequest {
  tier: 3 | 4;
  /** The developer's instructions. Never graph text, records, peers' or agents' messages, or model output. */
  system: string;
  turns: readonly ModelTurn[];
  tools?: readonly ToolSpec[];
  maxOutputTokens: number;
  run: ModelRun;
}

export interface ModelGateway {
  complete(req: ModelRequest): Promise<ModelResult>;
}

export interface Executor {
  enqueue(run: { agentInstallId: Id; trigger: Trigger; idempotencyKey: string }): Promise<void>;
  /** Runs whatever is due. Called by a worker, a cron tick, or the dev server. */
  runDue(now: Date): Promise<number>;
}

/** Rung 6. Code never runs in the host process. */
export interface ModuleRuntime {
  load(moduleHash: string, capabilities: Capability[]): Promise<{ invoke(name: string, input: unknown): Promise<unknown> }>;
}

/* ------------------------------------------------------------------------------------------ */
/* Reference implementations                                                                  */
/* ------------------------------------------------------------------------------------------ */

const RUNG_BY_TYPE: Record<NodeType, Rung> = {
  asset: 0,
  fact: 0,
  page: 0, // field and prop edits; tree edits are raised to 1 below
  route: 1,
  redirect: 1,
  theme: 2,
  collection: 3,
  form: 3,
  tool: 3,
  rule: 4,
  action: 4,
  component: 5,
  module: 6,
  agent: 4,
  policy: 4,
  link: 4,
  testimonial: 0,
};

const RISK_ORDER: RiskClass[] = ["content", "structure", "data", "logic", "code", "security"];
const SECURITY_TYPES: ReadonlySet<NodeType> = new Set<NodeType>(["agent", "policy", "link"]);
const ROUTING_TYPES: ReadonlySet<NodeType> = new Set<NodeType>(["page", "route", "redirect"]);

function riskOf(type: NodeType, rung: Rung): RiskClass {
  if (SECURITY_TYPES.has(type)) return "security";
  // A fact is a sourced, reviewed statement (M3-5): rung 0, but data, so an agent never publishes one alone.
  if (type === "fact") return "data";
  // A testimonial shows a person's published words (M3-14): rung 0, but data, so a person always approves it.
  if (type === "testimonial") return "data";
  if (rung === 6) return "code";
  if (rung >= 4) return "logic";
  if (rung === 3) return "data";
  if (rung >= 1) return "structure";
  return "content";
}

/** Fields of an existing page that a low-risk change may set: its metadata. */
const LOW_RISK_PAGE_PATHS: readonly (readonly string[])[] = [
  ["title"],
  ["description"],
  ["seo", "title"],
  ["seo", "description"],
  ["seo", "imageAlt"],
];
/** Props of an instance on an existing page that a low-risk change may set. */
const LOW_RISK_TEXT_PROPS: ReadonlySet<string> = new Set(["alt", "caption"]);
/** A path on this site: "/" then no second "/" or "\\" (which would leave it), and no whitespace or markup. */
const INTERNAL_PATH = /^\/(?![/\\])[^\s<>"'`]*$/;
const MAX_LOW_RISK_TEXT = 500;

/**
 * Whether one operation is a low-risk fix (SPEC §9, L2): a page's metadata, an image's alt text or
 * caption, or an internal link's target, on a page that already exists. Anything else is not.
 */
function lowRiskOp(op: Operation, type: NodeType, createdHere: boolean): boolean {
  if (type !== "page" || createdHere) return false;
  const text = (v: unknown) => typeof v === "string" && v.length <= MAX_LOW_RISK_TEXT;
  if (op.op === "setField")
    return text(op.value) && LOW_RISK_PAGE_PATHS.some((p) => p.length === op.path.length && p.every((k, i) => op.path[i] === k));
  if (op.op === "setProp") {
    if (LOW_RISK_TEXT_PROPS.has(op.prop)) return text(op.value);
    if (op.prop === "href") return typeof op.value === "string" && INTERNAL_PATH.test(op.value);
  }
  return false;
}

/**
 * A change's class, for autonomy (SPEC §9): `<riskClass>.r<rung>`, plus `.meta` when it is low risk,
 * e.g. "content.r0.meta", "structure.r1". Computed, never supplied.
 */
export const changeClass = (c: Classification): string => `${c.riskClass}.r${c.rung}${c.lowRisk ? ".meta" : ""}`;

/**
 * Classify a change set from its operations.
 * typeOf resolves the type of an existing node; createNode carries its own type.
 * Throws if an operation targets a node whose type cannot be resolved.
 */
export function classify(ops: Operation[], typeOf: (nodeId: Id) => NodeType | undefined): Classification {
  let rung: Rung = 0;
  let risk: RiskClass = "content";
  let destructive = false;
  let routing = false;
  const touched = new Set<string>();
  const created = new Map<Id, NodeType>();
  let lowRisk = ops.length > 0;

  for (const op of ops) {
    const type = op.op === "createNode" ? op.type : (created.get(op.nodeId) ?? typeOf(op.nodeId));
    if (!type) throw new Error(`Unknown node "${op.nodeId}". Create it first or fix the id.`);
    if (lowRisk && !lowRiskOp(op, type, created.has(op.nodeId))) lowRisk = false;
    if (op.op === "createNode") created.set(op.nodeId, op.type);

    let r: Rung = RUNG_BY_TYPE[type];
    const treeEdit = op.op === "addInstance" || op.op === "removeInstance" || op.op === "moveInstance";
    if (type === "page" && (treeEdit || op.op === "createNode" || op.op === "deleteNode")) r = 1;

    if (op.op === "deleteNode") destructive = true;
    if ((op.op === "createNode" || op.op === "deleteNode") && ROUTING_TYPES.has(type)) routing = true;

    switch (op.op) {
      case "createNode":
      case "deleteNode":
        touched.add(op.nodeId);
        break;
      case "setField":
        touched.add(`${op.nodeId}#field:${op.path.join(".")}`);
        break;
      case "setProp":
        touched.add(`${op.nodeId}#${op.instanceId}`);
        break;
      case "removeInstance":
        touched.add(`${op.nodeId}#${op.instanceId}`);
        break;
      case "addInstance":
        touched.add(`${op.nodeId}#${op.instance.id}`);
        touched.add(`${op.nodeId}#children:${op.parentId ?? "root"}:${op.slot}`);
        break;
      case "moveInstance":
        touched.add(`${op.nodeId}#${op.instanceId}`);
        touched.add(`${op.nodeId}#children:${op.parentId ?? "root"}:${op.slot}`);
        break;
    }

    if (r > rung) rung = r;
    const k = riskOf(type, r);
    if (RISK_ORDER.indexOf(k) > RISK_ORDER.indexOf(risk)) risk = k;
  }
  // Low risk only where nothing else marks the change: content at rung 0, no deletion, no route.
  lowRisk &&= rung === 0 && risk === "content" && !destructive && !routing;
  return { rung, riskClass: risk, destructive, routing, touched: [...touched].sort(), lowRisk };
}

/**
 * True when two sets of conflict keys overlap.
 * - A whole-node key ("home") conflicts with any key inside that node.
 * - Replacing a node's whole data ("home#field:", setField with an empty path) also conflicts
 *   with any key inside that node.
 * - A field conflicts with the fields inside it: "home#field:seo" and "home#field:seo.title".
 *   Paths are compared by segment, so "seo" does not cover "seoTitle". A segment that itself
 *   contains "." can only over-report a conflict, never miss one.
 */
export function conflicts(a: readonly string[], b: readonly string[]): boolean {
  const FIELD = "#field:";
  const nodeOf = (k: string) => k.split("#", 1)[0] as string;
  const coversNode = (k: string) => !k.includes("#") || k.endsWith(FIELD);
  const fieldPath = (k: string) => {
    const i = k.indexOf(FIELD);
    return i < 0 ? undefined : k.slice(i + FIELD.length);
  };
  const within = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer}.`);

  const bByNode = new Map<string, string[]>();
  for (const k of b) {
    const node = nodeOf(k);
    bByNode.set(node, [...(bByNode.get(node) ?? []), k]);
  }
  for (const ka of a) {
    const inNode = bByNode.get(nodeOf(ka));
    if (!inNode) continue;
    if (coversNode(ka)) return true; // a touches the whole node or its whole data
    const pa = fieldPath(ka);
    for (const kb of inNode) {
      if (kb === ka || coversNode(kb)) return true;
      const pb = fieldPath(kb);
      if (pa !== undefined && pb !== undefined && (within(pa, pb) || within(pb, pa))) return true;
    }
  }
  return false;
}

export interface PolicyInput {
  actor: Actor;
  /** Capabilities granted to this actor for this project. */
  granted: readonly Capability[];
  capability: Capability;
  /** What the change is (classify()). A publish without one is refused to everyone but the system. */
  classification?: Classification;
  autonomy?: AutonomyLevel; // agents: level for this change class
  /**
   * The change set has warnings from its validation (M4-4). Computed by the change-set service from
   * the findings each time it decides, never accepted from a caller. An agent's change with any
   * warning waits for a person at every level; a person's change is never held by one.
   */
  hasWarnings?: boolean;
  /** The run deciding has read untrusted content (TAINT_REVOKED applies). */
  tainted?: boolean;
  /**
   * The change set being approved or published was proposed by a tainted run (M4-2). Computed
   * by the change-set service from the stored mark, never accepted from a caller. Only a person
   * may approve or publish it; independent of `tainted`, which is about the deciding run.
   */
  changeSetTainted?: boolean;
  /**
   * This decision approves a waiting change set, and whoever approves is not a signed-in person: an
   * operator token, an agent, the system (R1-4). Computed by the change-set service from the caller,
   * never accepted from one. Refused to everyone: a token may be in an agent's hands.
   */
  approvalWithoutSignIn?: boolean;
  /**
   * An agent's remaining budget, where the policy provider knows it: at 0 or below, its writes are
   * refused. Absent, this rule does not apply: spending is reserved by the model gateway and the
   * runner on every call (T-16), whatever decide() is told.
   */
  budgetRemainingUsd?: number;
  /**
   * The staff role this decision would give someone (an invite, Enid Auth). A person may give a
   * role no higher than their own: owner > admin > editor > viewer. Only a person has a role, so
   * anyone else gives none.
   */
  grantsRole?: Role;
  /**
   * For records.own.*: the collection's access rule for this operation, read from the published
   * graph by the records service each time it decides, never accepted from a caller. Only "own"
   * lets a visitor act on their own records; absent counts as "none".
   */
  recordAccess?: "own" | "none";
  /**
   * For backend.read: the operation's input can carry free text (Track B1, proposal §4.3). Read
   * by the connector runtime from the operation's schema each time it decides, never accepted from
   * a caller. A tainted run may not make such a read, so text it was steered by cannot leave in a
   * query (T-48).
   */
  connectorFreeText?: boolean;
  /**
   * For backend.write by an agent: the owner has let this agent run this exact operation without
   * asking, and the allowance has not ended and has a use left today (Track B1, proposal §4.4).
   * Computed by the connector service from the stored allowance and operations each time it
   * decides, never accepted from a caller, and never set for a delete.
   */
  connectorAllowance?: boolean;
  /**
   * For a linked site (actor "app"): "live" when its connection covers this very call (M4-9): both
   * owners approved it, it has not ended or expired, and it names this action and every class of
   * data the action handles. "referral" (M4-10) when all of that holds and the call is a typed
   * referral with a record of the person's consent (isReferral, network.ts): it may store that one
   * record, and do nothing else, not even read. Computed by linkCovers (links.ts) from the stored
   * connection each time it decides, never accepted from a caller; absent counts as "none". Nobody
   * else's calls read it.
   */
  linkAccess?: "live" | "referral" | "none";
  stepUp?: boolean; // user re-authenticated recently
  projectFrozen?: boolean;
}

export interface PolicyDecision {
  decision: "allow" | "deny" | "require_approval";
  reason: string;
}

/** The roles in order, for grantsRole: nobody gives a role above their own. */
const ROLE_ORDER: readonly Role[] = ["viewer", "editor", "admin", "owner"];

const WRITE_CAPS: ReadonlySet<Capability> = new Set<Capability>([
  "pages.write",
  "data.write",
  "logic.write",
  "components.write",
  "modules.write",
  "publish",
  "rollback",
  "links.manage",
  "agents.manage",
  "policy.manage",
  "backend.write",
]);

/**
 * What a person may let a connected agent do (R1-2): read the site and its data, and propose
 * changes. Everything else is refused when a connection is made, and the database refuses it too.
 * A capability added to CAPABILITIES is not here until someone adds it.
 */
export const CONNECTION_CAPABILITIES = [
  "graph.read",
  "pages.write",
  "data.read",
  "data.write",
  "leads.read",
  "logic.write",
  "components.write",
  "analytics.read",
] as const satisfies readonly Capability[];

/** The writes that only store a change set for review. Approving and publishing one is decided as "publish". */
const PROPOSE_CAPS: ReadonlySet<Capability> = new Set<Capability>(["pages.write", "data.write", "logic.write", "components.write"]);

/**
 * Default policy. Deny by default; every allow has a stated reason.
 * This runs in code, outside any model, before and during execution.
 *
 * SECURITY-MODEL.md §4 is its specification, rule by rule in this order. A second version written
 * from that text (packages/testing/test/policy) is compared with this one on every combination of
 * representative inputs, so a rule changed here is changed there and in the text too.
 */
export function decide(i: PolicyInput): PolicyDecision {
  const deny = (reason: string): PolicyDecision => ({ decision: "deny", reason });
  const allow = (reason: string): PolicyDecision => ({ decision: "allow", reason });
  const approval = (reason: string): PolicyDecision => ({ decision: "require_approval", reason });
  const isWrite = WRITE_CAPS.has(i.capability);
  const c = i.classification;

  if (i.projectFrozen && isWrite && !(i.actor.type === "system" && i.capability === "rollback")) return deny("project_frozen");
  if (i.tainted && TAINT_REVOKED.has(i.capability)) return deny("tainted_run");
  // A tainted run keeps backend.read only for operations whose input cannot carry free text (T-48).
  if (i.tainted && i.capability === "backend.read" && i.connectorFreeText !== false) return deny("tainted_free_text_read");
  // Before the system's early return: publish() cannot use the system principal to ship it.
  if (i.changeSetTainted && i.capability === "publish" && i.actor.type !== "user") return deny("tainted_change_set");
  // Before the system's early return too: whatever the caller is granted, a signed-in person approves.
  if (i.approvalWithoutSignIn) return deny("approval_needs_sign_in");
  // Nobody gives a staff role above their own. Only a person has a role, so anyone else gives none.
  // A role comes from a host's stored string: one that is not in the order is no role (-1), and
  // nobody gives it.
  const ownRank = i.actor.type === "user" && i.actor.role ? ROLE_ORDER.indexOf(i.actor.role) : -1;
  const givenRank = i.grantsRole === undefined ? -1 : ROLE_ORDER.indexOf(i.grantsRole);
  const givesAboveOwn = i.grantsRole !== undefined && (givenRank === -1 || givenRank > ownRank);
  if (i.actor.type === "system") {
    // The system needs no grant, but what is only a visitor's or only an agent's is not its to do.
    if (i.capability === "records.own.read" || i.capability === "records.own.write") return deny("records_own_visitors_only");
    if (i.capability === "memory.write") return deny("memory_agents_only");
    return givesAboveOwn ? deny("role_above_own") : allow("system");
  }
  if (!i.granted.includes(i.capability)) return deny("capability_not_granted");
  // A linked site's grant is its connection (M4-9). Without a live one for this call it holds
  // nothing, whatever a host's policy provider says it was granted.
  if (i.actor.type === "app" && i.linkAccess !== "live" && i.linkAccess !== "referral") return deny("no_live_link");
  // A typed referral (M4-10) opens one thing: storing it.
  if (i.actor.type === "app" && i.linkAccess === "referral" && i.capability !== "records.create") return deny("referral_only_stores");
  if (givesAboveOwn) return deny("role_above_own");

  // An agent acting for a person (R1-2). It never gets more than that person would without a fresh
  // sign-in, so it is decided as them first; then everything it writes waits for a person, even
  // what they could do alone.
  if (i.actor.type === "delegate") {
    const person = i.actor.for;
    if (!person) return deny("delegate_without_person");
    if (i.capability !== "backend.write" && (i.capability === "rollback" || TAINT_REVOKED.has(i.capability))) return deny("delegate");
    const theirs = decide({ ...i, actor: { type: "user", id: person.id, ...(person.role ? { role: person.role } : {}) }, stepUp: false });
    // Their own reason to wait stands: step_up_to_publish also says who may preview the change.
    if (theirs.decision !== "allow") return theirs;
    return isWrite ? approval("delegate_write") : allow("delegate_read");
  }

  // A form submission (M3-2): one record, through a published form, for whoever it is granted to.
  // It changes no part of the app, so a freeze does not stop leads; it grants nothing else. A linked
  // site stores one record, by a typed referral with consent (M4-10); any other call of its only reads.
  if (i.capability === "records.create") {
    if (i.actor.type !== "app") return allow("record_create");
    return i.linkAccess === "referral" ? allow("linked_referral") : deny("linked_site_reads_only");
  }

  // A visitor's own records: only a visitor (staff use data.read and leads.read; agents and outside
  // callers never act as a customer), and only where the collection's rule for this operation is
  // "own". Which records are theirs is enforced by the records service and the store's query. Like
  // a form, it changes no part of the app, so a freeze does not stop it.
  if (i.capability === "records.own.read" || i.capability === "records.own.write") {
    if (i.actor.type !== "visitor") return deny("records_own_visitors_only");
    return i.recordAccess === "own" ? allow("record_own") : deny("collection_access_none");
  }

  // The app's own customers (Enid Auth, plan P5). A form (records.create) and their own records
  // (records.own.*) were decided above; every other capability is a change to the app or a staff
  // read (the graph's drafts, leads, records, analytics), and is refused whatever is granted.
  if (i.actor.type === "visitor") return deny("visitor");

  // An agent's own memory (M4-15): only an agent writes it, and only where its run holds the grant
  // (runPolicy gives it only to an install with memory on). People edit memory from the approvals
  // page, decided as agents.manage; nobody else writes it.
  if (i.capability === "memory.write") return i.actor.type === "agent" ? allow("agent_memory") : deny("memory_agents_only");

  if (i.actor.type === "external-agent" || i.actor.type === "app") {
    // A connector write (Track B1) waits for a person, never runs on an outside caller's word. It is
    // in TAINT_REVOKED, so it is decided here, before the line below refuses those; a tainted
    // caller was refused above.
    if (i.capability === "backend.write") return approval("external_backend_write");
    // Outside callers reach the app only through exposed actions; they never publish.
    if (i.capability === "publish" || i.capability === "rollback" || TAINT_REVOKED.has(i.capability)) return deny("external_actor");
    if (isWrite) return approval("external_write");
    return allow("exposed_read");
  }

  if (i.actor.type === "user") {
    const role = ownRank === -1 ? undefined : i.actor.role;
    if (!role || role === "viewer") return isWrite ? deny("role_viewer") : allow("role_read");
    if (!isWrite) return allow("role_read");
    // The rules below read the change, so a publish that names none is refused, as an agent's is.
    if (i.capability === "publish" && !c) return deny("unclassified_publish");
    const rung = c?.rung ?? 0;
    const sensitive = c?.riskClass === "security" || c?.riskClass === "code" || rung >= 3;
    if (role === "editor") {
      if (c?.riskClass === "security" || c?.riskClass === "code" || rung === 6) return deny("role_editor");
      // A connector write needs an owner or admin (Track B1, D4).
      if (i.capability === "backend.write") return approval("editor_needs_admin");
      if (rung >= 3 || c?.destructive) return approval("editor_needs_admin");
      return allow("role_editor");
    }
    if (sensitive && !i.stepUp) {
      // Proposing only stores the change for review, so it is held rather than refused: whoever
      // approves or publishes it is decided as "publish", which still needs the step-up. A
      // security-class change is not even stored without it.
      if (PROPOSE_CAPS.has(i.capability) && c?.riskClass !== "security") return approval("step_up_to_publish");
      return deny("step_up_required");
    }
    return allow(`role_${role}`);
  }

  // Agents.
  if (!isWrite) return allow("agent_read");
  if (i.budgetRemainingUsd !== undefined && !(i.budgetRemainingUsd > 0)) return deny("budget_exhausted");
  // A connector write is a pending operation for a person to approve (Track B1, D4), unless the
  // owner let this agent run this operation without asking. Never a delete: deletes always wait.
  // A tainted run was refused above (TAINT_REVOKED).
  if (i.capability === "backend.write")
    return i.connectorAllowance === true && c?.destructive !== true ? allow("backend_allowance") : approval("backend_write_pending");
  const proposes = PROPOSE_CAPS.has(i.capability);
  const level = i.autonomy ?? "L1";
  // L0 reads and reports. Decided before what the change holds, so a warning never turns it into a wait.
  if (level === "L0" && (proposes || i.capability === "publish")) return deny("autonomy_observe_only");
  // Proposing is cheap and reviewable; publishing is the gate.
  if (proposes) return allow("agent_propose");
  if (i.capability !== "publish") return approval("agent_privileged");
  if (!c) return deny("unclassified_publish");
  // Only content and structure are ever automatic, below rung 3, and never a deletion.
  if ((c.riskClass !== "content" && c.riskClass !== "structure") || c.destructive || c.rung >= 3) return approval("never_automatic");
  if (i.hasWarnings) return approval("warnings");
  switch (level) {
    case "L0": // refused above
      return deny("autonomy_observe_only");
    case "L1":
      return approval("autonomy_propose");
    case "L2":
      return c.rung === 0 && c.lowRisk === true && !c.routing ? allow("autonomy_low_risk") : approval("autonomy_l2_limit");
    case "L3":
      return c.rung <= 1 && !c.routing ? allow("autonomy_content") : approval("autonomy_l3_limit");
  }
}
