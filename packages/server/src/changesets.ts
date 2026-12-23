/**
 * Change-set service (BUILD_PLAN M1-3; SPEC §5).
 *
 *   propose ─► structural validation + classify ─► decide ─► invalid | approved | awaiting_approval
 *   approve / reject ─► decide for the approver
 *   publish ─► SPEC §5.4: re-decide with current grants, rebase or conflict, then commit and go live in one step
 *
 * All authorization goes through decide() (AGENTS.md rule 3); grants are fetched fresh for every
 * decision. Every decision, including denials, writes an audit entry (R-AUDIT). The author never
 * supplies a classification: input is parsed strictly and classification is computed (rule 5).
 */
import { z } from "zod";
import {
  checksOf,
  EvidenceList,
  actorKey,
  applyOperations,
  classify,
  conflicts,
  decide,
  Id,
  Operation,
  VersionId,
  type ActorRef,
  type AuditEvent,
  type Capability,
  type ChangeSetStatus,
  type ChangeSetRecord,
  type ChangeSetStore,
  type ChangeSetUpdate,
  type ChangeSetPage,
  type OpenStatus,
  type Rejection,
  type UrgentNotice,
  type RejectionKind,
  OPEN_STATUSES,
  REJECTION_KINDS,
  type Classification,
  type Finding,
  pageQualityFindings,
  pageRemovalFindings,
  rebaseOperations,
  expandPage,
  addedUses,
  agentTextFindings,
  backstopActive,
  describeUse,
  policyCounts,
  unclearPolicyFindings,
  isComposite,
  type CompositeResolver,
  QUALITY_POLICY_ID,
  QualityPolicy,
  seoLintFindings,
  type Graph,
  type GraphNode,
  type JsonObject,
  type NodeType,
  type PolicyContext,
  type PolicyContextProvider,
  type ProjectControl,
  type PolicyDecision,
  type Registry,
  type StorageAdapter,
  type GraphScanner,
  buildComposites,
  buildForms,
  CollectionData,
  collectionChange,
  formRefs,
  missingForms,
  buildTools,
  calculatorRefs,
  missingTools,
  buildFacts,
  visibleText,
  buildTestimonials,
  recordProblem,
  testimonialRefs,
  TESTIMONIAL_COMPONENT,
  testimonialReferenceFindings,
  type RecordStore,
  combinationOf,
  CONTENT_POLICY_ID,
  DEFAULT_WEEKLY_CAP,
  compositeDefaultRefs,
  factComposites,
  factRefs,
  factReferenceFindings,
  isoDay,
  isParamRoute,
  regulatedFindings,
  policyTextFindings,
  thinFindings,
  redirectFindings,
  AgentInstall,
  AssetData,
  assetFindings,
  ASSET_PATH,
  seoFindings,
  seoOf,
  type BlobStore,
  type VersionHistory,
  treeRefs,
  type StoredClassification,
  TREE_FIELD,
  TREE_TYPES,
  validateTheme,
  validateTree,
  type Instance,
} from "@enidjs/core";
import { frozenAware } from "./policy";

export class ChangeSetError extends Error {
  override name = "ChangeSetError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** What to change after a refusal that no grant and no approval would lift. */
const FIX: Readonly<Record<string, string>> = {
  upload_needs_person:
    "An upload cannot wait for approval, so a person has to do it. Ask them to upload the file, then propose the change that uses it.",
  step_up_required:
    "Sign in again as an owner or admin, then repeat it within a few minutes. An operator token is never a recent sign-in, so do it in the browser.",
  approval_needs_sign_in:
    "Only a signed-in person approves a change that waits, never an operator token or an agent. Open its page at /_enid/approvals in a browser, signed in as someone who may publish it.",
  autonomy_observe_only: "An agent at L0 only reads and reports. An owner can raise its level.",
};

/** decide() refused. reason is decide()'s reason code. */
export class PolicyDeniedError extends ChangeSetError {
  override name = "PolicyDeniedError";
  constructor(readonly reason: string) {
    super("policy.denied", `Not allowed (${reason}). ${FIX[reason] ?? "Ask an owner or admin for the capability, or for approval."}`);
  }
}

export const ProposeInput = z
  .object({
    projectId: Id,
    intent: z.string().min(1).max(500),
    ops: z.array(Operation).min(1).max(500),
    /** The version the change was made against. Defaults to production's published version. */
    base: VersionId.optional(),
    /** What prompted it (M4-6): typed references (a monitor run, a scanner finding, a watch, a metric, an owner's request), no free text. */
    evidence: EvidenceList.optional(),
    /**
     * Wait for a person whatever decide() allows (M4-13: an action whose maintenance settings say
     * "propose"). It can only make a proposal stricter: true or absent, never false.
     */
    hold: z.literal(true).optional(),
  })
  .strict();
export type ProposeInput = z.infer<typeof ProposeInput>;

export type Environment = "staging" | "production";

export interface ProposeResult {
  id: Id;
  status: ChangeSetStatus;
  findings: Finding[];
  reason: string;
}

export type PublishResult =
  | { status: "published"; version: VersionId }
  | { status: "conflict"; with: Id[] }
  | { status: "invalid"; findings: Finding[] }
  | { status: "awaiting_approval"; reason: string }
  /** Nothing was published, and it can be tried again. `watching`: an agent's publish that waits for the open watch to end (R2-2). */
  | { status: "approved"; busy: true; watching?: true };

export interface ChangeSetServiceDeps {
  /**
   * Urgent notices (M4-5, E8): called when a security-class change waits for a person, so the owner
   * hears at once. A failure here never fails the proposal.
   */
  notify?: (notice: Omit<UrgentNotice, "at">) => Promise<void>;
  /**
   * The post-publish watch (M4-6, SPEC §5.4 step 7): told of every publish, after the pointer moved.
   * A failure here never fails the publish (the change is live); it is audited.
   */
  watch?: {
    published: (cs: ChangeSetRecord, env: Environment, version: VersionId, previous: VersionId) => Promise<unknown>;
    /** Whether an agent's publish has to wait, because the last one is still watched (R2-2). A failure here fails the publish. */
    holds?: (env: Environment, current: VersionId) => Promise<boolean>;
  };
  /** Told of every rejection, after it is stored (autonomy demotes on "wrong"). A failure is audited. */
  onRejected?: (cs: ChangeSetRecord, rejection: Rejection) => Promise<void>;
  /** The proposing run's cost so far, from the ledger (M4-6 history). Null when unknown. */
  runCost?: (projectId: Id, runId: Id) => Promise<number | null>;
  /**
   * Model review, step 4 (M4-4, E5): asked about content-class changes from agents only, with the
   * text the change adds (untrusted), the site's current facts, and the pages' published text. It
   * returns a model_review warning, or null when it agrees. People's changes and other classes are
   * never sent: zero tokens. Without it, step 4 does not run.
   */
  review?: (input: {
    added: string[];
    facts: string[];
    published: string[];
    publishedUntrusted?: string[];
  }) => Promise<{ finding: Finding | null }>;
  /** Versions and nodes; listNodes reads the version's composites and, when one changes, its pages. */
  storage: StorageAdapter & GraphScanner;
  changeSets: ChangeSetStore;
  policy: PolicyContextProvider;
  /** The freeze switch, read on every decision. */
  control: ProjectControl;
  /** The components the host provides. Every page or component tree a change touches is checked against it. */
  registry: Registry;
  /** Uploaded files (M3-6): an asset node must name a stored file. Without it, asset nodes are refused. */
  blobs?: BlobStore;
  /** Hosts redirect nodes may send visitors to, besides this site (SitePolicy.redirectHosts; M3-6, T-32). Default none. */
  redirectHosts?: readonly string[];
  /** The version history, for the weekly cap on combination pages (M3-5). Without it, only this change set counts. */
  history?: VersionHistory;
  /**
   * Form records (M3-14): a testimonial cites one, and its record is checked at proposal and at
   * publish. Without it, every change that cites or approves a testimonial is refused.
   */
  records?: Pick<RecordStore, "getRecord">;
  /**
   * Video players embed@1 may use (M3-14; SitePolicy.embeds). Without it, none: every embed@1 is
   * refused, so a page never asks for a frame the site's Content-Security-Policy blocks.
   */
  embeds?: readonly string[];
  /** Compare-and-swap attempts before publish reports busy (SPEC §5.4 step 5). */
  maxPublishAttempts?: number;
  now?: () => Date;
}

/** The write capability each node type needs (CAPABILITIES in contracts.ts). */
const CAPABILITY_BY_TYPE: Readonly<Record<NodeType, Capability>> = {
  route: "pages.write",
  page: "pages.write",
  redirect: "pages.write",
  asset: "pages.write",
  fact: "pages.write",
  testimonial: "pages.write",
  theme: "pages.write",
  collection: "data.write",
  form: "data.write",
  tool: "data.write",
  rule: "logic.write",
  action: "logic.write",
  component: "components.write",
  module: "modules.write",
  agent: "agents.manage",
  policy: "policy.manage",
  link: "links.manage",
};

/** The strictest of several decisions: deny, then require_approval, then allow. */
function strictest(decisions: PolicyDecision[]): PolicyDecision {
  return (
    decisions.find((d) => d.decision === "deny") ??
    decisions.find((d) => d.decision === "require_approval") ??
    decisions[0] ?? { decision: "deny", reason: "no_capability" }
  );
}

const stored = (c: Classification): StoredClassification => ({
  rung: c.rung,
  riskClass: c.riskClass,
  destructive: c.destructive,
  touched: c.touched,
  ...(c.lowRisk === true ? { lowRisk: true } : {}),
});
/**
 * The approver as stored in decidedBy: "type:id", with "#token" when they acted through an operator
 * token ("#" is not allowed in ids), so publish decides again with that token's scopes.
 */
/**
 * The author as a change set stores it: never the session it came from (Enid Auth, plan P6). A
 * later decision about the change set reads no step-up from an old session.
 */
const storedActor = (a: ActorRef): ActorRef => ({
  type: a.type,
  id: a.id,
  ...(a.token ? { token: a.token } : {}),
  ...(a.runId ? { runId: a.runId } : {}),
});
/** An outside caller's words are untrusted content (rule 9), so whatever it proposes is marked. */
const fromOutside = (a: ActorRef): boolean => a.type === "external-agent" || a.type === "app" || a.type === "delegate";
const principalKey = (a: ActorRef): string => `${actorKey(a)}${a.token ? `#${a.token}` : ""}`;
const parseActorKey = (key: string): ActorRef => {
  const [identity = "", token] = key.split("#");
  const i = identity.indexOf(":");
  const ref = { type: identity.slice(0, i) as ActorRef["type"], id: identity.slice(i + 1) };
  return token ? { ...ref, token } : ref;
};
const NO_CLASSIFICATION: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };

type Validation =
  | { ok: true; classification: Classification; types: Set<NodeType>; warnings: Finding[] }
  | { ok: false; findings: Finding[]; types: Set<NodeType> };

/** A change to the theme or a composite changes how pages look (rung 2 and 5; BUILD_PLAN M3-1). */
const VISUAL_REVIEW: Finding = {
  level: "warning",
  step: "quality",
  code: "visual.review",
  message:
    "This changes how pages look. Before approving, compare every page as it is and as it would be: enid preview <change set id> --visual.",
};

/** A page or composite whose composites cannot be expanded is refused, never checked in part. */
const tooLargeToCheck = (nodeId: Id, problem: string): Finding => ({
  level: "error",
  step: "structural",
  code: "composite.too_large",
  nodeId,
  message: `"${nodeId}" cannot be checked: ${problem}. Use fewer or shallower composites on it.`,
});

/**
 * The props of a coded component whose values the code fixes (z.enum, z.literal, z.boolean, through
 * optional, default, nullable): the backstop does not read them as an agent's words.
 */
type ZodLike = { _zod?: { def?: { type?: string; innerType?: unknown } } };
function fixedPropsOf(registry: ChangeSetServiceDeps["registry"]): (component: string) => ReadonlySet<string> {
  const cache = new Map<string, ReadonlySet<string>>();
  return (component) => {
    const known = cache.get(component);
    if (known) return known;
    const out = new Set<string>();
    const shape = (registry.get(component) as { props?: { shape?: Record<string, unknown> } } | undefined)?.props?.shape ?? {};
    for (const [key, schema] of Object.entries(shape)) {
      let t = schema as ZodLike | undefined;
      for (
        let n = 0;
        n < 6 && t?._zod?.def && ["optional", "default", "nullable", "readonly", "prefault"].includes(t._zod.def.type ?? "");
        n++
      )
        t = t._zod.def.innerType as ZodLike | undefined;
      if (["enum", "literal", "boolean"].includes(t?._zod?.def?.type ?? "")) out.add(key);
    }
    cache.set(component, out);
    return out;
  };
}

/** How a person rejects a change (M4-5, E12): why, and whether it was wrong or only not wanted now. */
export interface RejectInput {
  reason: string;
  kind: RejectionKind;
}
function parseRejection(input: unknown): Rejection {
  const o = input as Partial<RejectInput> | null;
  if (!o || typeof o !== "object" || Object.keys(o).some((k) => k !== "reason" && k !== "kind"))
    throw new ChangeSetError("changeset.reject", 'Reject with {"reason": "...", "kind": "wrong" | "not_now"} and nothing else.');
  if (typeof o.kind !== "string" || !REJECTION_KINDS.includes(o.kind as RejectionKind))
    throw new ChangeSetError(
      "changeset.reject",
      'Say whether the change was wrong or is only not wanted now: "kind": "wrong" (it demotes the agent) or "not_now" (it changes nothing else).',
    );
  const reason = typeof o.reason === "string" ? o.reason.trim() : "";
  if (!reason || reason.length > 500)
    throw new ChangeSetError("changeset.reject", 'Give a reason of 1 to 500 characters: "reason": "...".');
  return { reason, kind: o.kind as RejectionKind };
}

/** One waiting change set, as the approvals list shows it (M4-5). */
export interface ChangeSetSummary {
  id: Id;
  intent: string;
  status: ChangeSetStatus;
  actor: { type: ActorRef["type"]; id: Id };
  /** Proposed by a tainted run: only a person may approve it. */
  tainted: boolean;
  classification: ChangeSetRecord["classification"];
  /** What changes, one line per operation. */
  changes: string[];
  findings: { errors: number; warnings: number; items: { level: Finding["level"]; code: string; message: string }[] };
  createdAt: string;
  /** POST here to make a preview version of it. */
  preview: string;
}
/** One line per operation, from the op itself (never from free text in it beyond ids and paths). */
export const describeOp = (op: Operation): string => {
  switch (op.op) {
    case "createNode":
      return `Create ${op.type} "${op.nodeId}"`;
    case "deleteNode":
      return `Delete "${op.nodeId}"`;
    case "setField":
      return `Set ${op.path.join(".")} on "${op.nodeId}"`;
    case "setProp":
      return `Set ${op.prop} of instance "${op.instanceId}" on "${op.nodeId}"`;
    case "addInstance":
      return `Add instance "${op.instance.id}" (${op.instance.component}) to "${op.nodeId}"`;
    case "removeInstance":
      return `Remove instance "${op.instanceId}" from "${op.nodeId}"`;
    case "moveInstance":
      return `Move instance "${op.instanceId}" on "${op.nodeId}"`;
    default:
      return `Change "${(op as { nodeId?: string }).nodeId ?? "?"}"`;
  }
};
/** A change set as the approvals list shows it. */
export const summarizeChangeSet = (cs: ChangeSetRecord): ChangeSetSummary => ({
  id: cs.id,
  intent: cs.intent,
  status: cs.status,
  actor: { type: cs.actor.type, id: cs.actor.id },
  tainted: cs.tainted,
  classification: cs.classification,
  changes: cs.ops.slice(0, 50).map(describeOp),
  findings: {
    errors: cs.findings.filter((f) => f.level === "error").length,
    warnings: cs.findings.filter((f) => f.level === "warning").length,
    items: cs.findings.slice(0, 20).map((f) => ({ level: f.level, code: f.code, message: f.message })),
  },
  createdAt: cs.createdAt,
  preview: `/_enid/api/change-sets/${encodeURIComponent(cs.id)}/preview`,
});

export function changeSetService(deps: ChangeSetServiceDeps) {
  const { storage, changeSets, registry } = deps;
  const fixedProps = fixedPropsOf(registry);
  const policy = frozenAware(deps.policy, deps.control);
  const attempts = deps.maxPublishAttempts ?? 3;
  const now = deps.now ?? (() => new Date());

  /** The text a change adds to the pages it touches, and their text before it (step 4's input). */
  async function reviewInput(projectId: Id, base: VersionId, ops: Operation[]) {
    const named = [...new Set(ops.map((op) => op.nodeId))];
    const graph = new Map<Id, GraphNode>();
    const tainted = new Set<Id>();
    for (const id of named) {
      const n = await storage.readNode(projectId, base, id);
      if (n) graph.set(id, { type: n.type, data: n.data as JsonObject });
      if (n?.tainted) tainted.add(id);
    }
    const result = applyOperations(graph as Graph, ops);
    if (!result.ok) return null;
    const added: string[] = [];
    const published: string[] = [];
    const publishedUntrusted: string[] = [];
    for (const id of named) {
      const before = graph.get(id);
      const after = result.graph.get(id);
      if ((before?.type ?? after?.type) !== "page") continue;
      const had = before ? visibleText(before.data).texts : [];
      // A revision a tainted change set wrote is context, but never trusted context.
      (tainted.has(id) ? publishedUntrusted : published).push(...had);
      // What the page shows after it that it did not show before, as a multiset.
      const left = new Map<string, number>();
      for (const t of had) left.set(t, (left.get(t) ?? 0) + 1);
      for (const t of after ? visibleText(after.data).texts : []) {
        const n = left.get(t) ?? 0;
        if (n > 0) left.set(t, n - 1);
        else added.push(t);
      }
    }
    const facts = [...buildFacts(await storage.listNodes(projectId, base, ["fact", "policy"]), isoDay(now())).byKey.entries()]
      .filter(([, f]) => f.current)
      .map(([key, f]) => `${key}: ${JSON.stringify((f.data as { value?: unknown }).value ?? "")}`);
    return { added, facts, published, ...(publishedUntrusted.length ? { publishedUntrusted } : {}) };
  }

  /**
   * The model review's warning, kept with the change set from its proposal: validation runs again
   * at approval and publish, and must not lose it (step 4 runs once, at proposal).
   */
  const carried = (cs: ChangeSetRecord): Finding[] => cs.findings.filter((f) => f.step === "model_review" && f.level === "warning");

  /** Step 4 for a valid change: a model_review warning, or nothing. Content-class changes from agents only. */
  async function modelReviewFinding(projectId: Id, base: VersionId, ops: Operation[], by: ActorRef, c: Classification): Promise<Finding[]> {
    // Every agent change that could publish without a person: content, and structure at rung 1 or
    // below (L3 publishes those). Other classes always wait for a person.
    if (!deps.review || by.type !== "agent" || !(c.riskClass === "content" || (c.riskClass === "structure" && c.rung <= 1))) return [];
    const input = await reviewInput(projectId, base, ops);
    if (!input || !input.added.length) return [];
    const { finding } = await deps.review(input);
    return finding ? [finding] : [];
  }

  /**
   * Structural validation (SPEC §5.3 step 1): applies the ops to the base version without writing
   * anything, checks every touched page or component tree against the registry, and classifies.
   */
  async function validate(projectId: Id, base: VersionId, ops: Operation[]): Promise<Validation> {
    const named = [...new Set(ops.map((op) => op.nodeId))];
    const graph = new Map<Id, GraphNode>();
    for (const id of named) {
      const n = await storage.readNode(projectId, base, id);
      if (n) graph.set(id, { type: n.type, data: n.data as JsonObject });
    }
    const types = new Set<NodeType>([...graph.values()].map((n) => n.type));
    for (const op of ops) if (op.op === "createNode") types.add(op.type);
    const result = applyOperations(graph as Graph, ops);
    if (!result.ok) return { ok: false, findings: [result.finding], types };
    // Composites (M3-1): trees are checked against the code plus every composite in the result.
    const components = new Map((await storage.listNodes(projectId, base, ["component"])).map((n) => [n.id, n]));
    const baseComponents = [...components.values()];
    for (const id of named) {
      const n = result.graph.get(id);
      if (n?.type === "component") components.set(id, { id, type: n.type, data: n.data });
      else components.delete(id);
    }
    const built = buildComposites(registry, [...components.values()]);
    const versionRegistry = built.registry;
    // Composites as they render, for the quality and policy checks: after the change, and before it
    // (with the base version's composites, so a composite change shows what it adds).
    const resolverOf =
      (reg: typeof versionRegistry): CompositeResolver =>
      (ref) => {
        const def = reg.get(ref);
        if (!isComposite(def)) return undefined;
        const defaults: Record<string, unknown> = {};
        for (const [k, spec] of Object.entries(def.composite.specs))
          if ((spec as { default?: unknown }).default !== undefined) defaults[k] = (spec as { default?: unknown }).default;
        return { tree: def.composite.tree, defaults };
      };
    const resolveAfter = resolverOf(versionRegistry);
    let baseRegistry: typeof versionRegistry | undefined;
    // With no composite in the change, the base's composites are this version's.
    const componentChanged = named.some((id) => graph.get(id)?.type === "component" || result.graph.get(id)?.type === "component");
    const resolveBefore: CompositeResolver = componentChanged
      ? (ref) => resolverOf((baseRegistry ??= buildComposites(registry, baseComponents).registry))(ref)
      : resolveAfter;

    // A changed composite re-checks every composite that uses it and every page that uses those.
    const affectedRefs = new Set<string>();
    const affected = new Set<Id>();
    for (const id of named) {
      const before = graph.get(id);
      if (before?.type === "component") {
        affected.add(id);
        const d = before.data as { name?: unknown; version?: unknown };
        if (typeof d.name === "string" && typeof d.version === "number") affectedRefs.add(`${d.name}@${d.version}`);
      }
      if (components.has(id)) affected.add(id);
      const after = built.refOf.get(id);
      if (after) affectedRefs.add(after);
    }
    for (let grew = affectedRefs.size > 0; grew;) {
      grew = false;
      for (const [id, used] of built.uses) {
        if (affected.has(id) || ![...used].some((r) => affectedRefs.has(r))) continue;
        affected.add(id);
        const ref = built.refOf.get(id);
        if (ref) affectedRefs.add(ref);
        grew = true;
      }
    }
    const compositeFindings = built.findings.filter((f) => f.nodeId !== undefined && affected.has(f.nodeId));

    // An unknown component, prop, or slot is rejected here, never at render time (SPEC §7).
    const pages = new Map<Id, Record<string, Instance[]> | undefined>();
    for (const id of named) {
      const node = result.graph.get(id);
      if (node && TREE_TYPES.has(node.type) && node.type !== "component")
        pages.set(id, node.data[TREE_FIELD] as unknown as Record<string, Instance[]> | undefined);
    }
    if (affectedRefs.size) {
      for (const p of await storage.listNodes(projectId, base, ["page"])) {
        if (pages.has(p.id) || named.includes(p.id)) continue;
        const slots = p.data[TREE_FIELD] as unknown as Record<string, Instance[]> | undefined;
        if ([...treeRefs(slots)].some((r) => affectedRefs.has(r))) pages.set(p.id, slots);
      }
    }
    const treeFindings = [...pages].flatMap(([id, slots]) => validateTree(versionRegistry, slots, id));
    if (compositeFindings.length || treeFindings.length)
      return { ok: false, findings: [...compositeFindings, ...treeFindings].slice(0, 50), types };
    // Collections and forms (M3-2; rung 3): checked together; a collection only expands (T-34).
    const isFormType = (type: NodeType | undefined) => type === "collection" || type === "form";
    const formNodes = new Map((await storage.listNodes(projectId, base, ["collection", "form"])).map((n) => [n.id, n]));
    for (const id of named) {
      const n = result.graph.get(id);
      if (n && isFormType(n.type)) formNodes.set(id, { id, type: n.type, data: n.data });
      else formNodes.delete(id);
    }
    const formSet = buildForms([...formNodes.values()]);
    const formFindings: Finding[] = [];
    const touched = named.filter((id) => isFormType(graph.get(id)?.type) || isFormType(result.graph.get(id)?.type));
    if (touched.length) {
      const names = new Set<string>();
      for (const id of touched) {
        for (const n of [graph.get(id), result.graph.get(id)]) {
          const name = n?.type === "collection" ? (n.data as { name?: unknown }).name : undefined;
          if (typeof name === "string") names.add(name);
        }
        const before = graph.get(id);
        if (before?.type !== "collection") continue;
        const after = result.graph.get(id);
        const contract = (message: string) =>
          formFindings.push({ level: "error", step: "structural", code: "collection.contract", nodeId: id, message });
        if (!after) {
          contract(`Deleting collection "${id}" would separate its stored records from the site. Deprecate its fields instead.`);
          continue;
        }
        const b = CollectionData.safeParse(before.data);
        const a = CollectionData.safeParse(after.data);
        if (b.success && a.success) for (const m of collectionChange(b.data, a.data)) contract(m);
      }
      const affected = new Set(touched);
      for (const n of formNodes.values())
        if (n.type === "form" && names.has(String((n.data as { collection?: unknown }).collection))) affected.add(n.id);
      formFindings.push(...formSet.findings.filter((f) => f.nodeId !== undefined && affected.has(f.nodeId)));
      for (const pg of await storage.listNodes(projectId, base, ["page"])) {
        if (pages.has(pg.id) || named.includes(pg.id)) continue;
        const slots = pg.data[TREE_FIELD] as unknown as Record<string, Instance[]> | undefined;
        if (formRefs(slots).some((r) => affected.has(r.formId))) pages.set(pg.id, slots);
      }
    }
    for (const [id, slots] of pages) formFindings.push(...missingForms(id, slots, formSet.forms));
    if (formFindings.length) return { ok: false, findings: formFindings.slice(0, 50), types };
    // Calculators (M3-4; rung 3): every formula checks and every test vector passes before a
    // calculator can be published, and every page places only calculators that do.
    const touchedTools = named.filter((id) => graph.get(id)?.type === "tool" || result.graph.get(id)?.type === "tool");
    if (touchedTools.length || [...pages.values()].some((s) => calculatorRefs(s).length > 0)) {
      const toolNodes = new Map((await storage.listNodes(projectId, base, ["tool"])).map((n) => [n.id, n]));
      for (const id of named) {
        const n = result.graph.get(id);
        if (n?.type === "tool") toolNodes.set(id, { id, type: n.type, data: n.data });
        else toolNodes.delete(id);
      }
      const toolSet = buildTools([...toolNodes.values()]);
      const toolFindings = toolSet.findings.filter((f) => f.nodeId !== undefined && touchedTools.includes(f.nodeId));
      const placing = new Map(pages);
      if (touchedTools.length) {
        for (const pg of await storage.listNodes(projectId, base, ["page"])) {
          if (placing.has(pg.id) || named.includes(pg.id)) continue;
          const slots = pg.data[TREE_FIELD] as unknown as Record<string, Instance[]> | undefined;
          if (calculatorRefs(slots).some((r) => touchedTools.includes(r.toolId))) placing.set(pg.id, slots);
        }
      }
      for (const [id, slots] of placing) toolFindings.push(...missingTools(id, slots, toolSet.tools));
      if (toolFindings.length) return { ok: false, findings: toolFindings.slice(0, 50), types };
    }
    // A theme is tokens of closed types with readable text (BUILD_PLAN M3-1; rung 2).
    const themeFindings = named.flatMap((id) => {
      const node = result.graph.get(id);
      return node?.type === "theme" ? validateTheme(id, node.data) : [];
    });
    if (themeFindings.length) return { ok: false, findings: themeFindings, types };
    // Embeds (M3-14): only providers this site allows, on pages and through composites' bindings.
    const embedProblems = [
      ...[...pages].flatMap(([id, slots]) => embedFindings(id, slots, null)),
      ...named.flatMap((id) => {
        const n = result.graph.get(id);
        if (n?.type !== "component") return [];
        const data = n.data as { props?: Record<string, { type?: string; options?: string[] }> } & Record<string, unknown>;
        return embedFindings(id, data[TREE_FIELD] as Record<string, Instance[]> | undefined, data.props ?? {});
      }),
    ];
    if (embedProblems.length) return { ok: false, findings: embedProblems.slice(0, 50), types };
    // Redirects (M3-6, T-32): same-site or an allowed host; no page at the same path; no chains.
    const routing = named.filter((id) => {
      const t = result.graph.get(id)?.type;
      return t === "redirect" || t === "route";
    });
    const redirectAffected = named.some((id) => graph.get(id)?.type === "redirect" || graph.get(id)?.type === "route");
    if (routing.length || redirectAffected) {
      const nodes = new Map((await storage.listNodes(projectId, base, ["redirect", "route"])).map((n) => [n.id, n]));
      for (const id of named) {
        const n = result.graph.get(id);
        if (n && (n.type === "redirect" || n.type === "route")) nodes.set(id, { id, type: n.type, data: n.data });
        else nodes.delete(id);
      }
      const redirectProblems = redirectFindings([...nodes.values()], routing, deps.redirectHosts ?? []);
      if (redirectProblems.length) return { ok: false, findings: redirectProblems.slice(0, 50), types };
    }
    // Assets (M3-6, SPEC §5.3 "assets exist"): an asset node names a stored file, as it was
    // stored; pages and composites link only to the version's assets.
    const assetProblems = await checkAssets(projectId, base, named, graph, result.graph);
    if (assetProblems.length) return { ok: false, findings: assetProblems.slice(0, 50), types };
    // Agent installs (M4-2): an agent node is an install, checked strictly (a security-class change).
    const installProblems: Finding[] = [];
    for (const id of named) {
      const n = result.graph.get(id);
      if (n?.type !== "agent") continue;
      const parsed = AgentInstall.safeParse(n.data);
      if (parsed.success) continue;
      const i = parsed.error.issues[0];
      installProblems.push({
        level: "error",
        step: "structural",
        code: "agent.invalid",
        nodeId: id,
        message: `Agent node "${id}" ${i?.path.join(".") || "(data)"}: ${i?.message ?? "not valid"}. An install is { "agent": "<id>@<version>", "grants": [capabilities], "autonomy": "L0" to "L3" }, nothing else.`,
      });
    }
    if (installProblems.length) return { ok: false, findings: installProblems.slice(0, 50), types };
    // SEO (M3-7): seo settings are valid, and a canonical names a page of the version.
    const seoPages = named.filter((id) => {
      const n = result.graph.get(id);
      return n?.type === "page" && (n.data as { seo?: unknown }).seo !== undefined;
    });
    const goneRoutes = named.filter((id) => graph.get(id)?.type === "route" && result.graph.get(id)?.type !== "route");
    if (seoPages.length || goneRoutes.length) {
      const paths = new Set(
        (await storage.listNodes(projectId, base, ["route"])).map((n) => n.id).filter((id) => !goneRoutes.includes(id)),
      );
      for (const id of named) if (result.graph.get(id)?.type === "route") paths.add(id);
      const routePaths = new Set([...paths].filter((id) => id.startsWith("route:")).map((id) => id.slice("route:".length)));
      const seoProblems = seoPages.flatMap((id) => seoFindings(id, result.graph.get(id)?.data as Record<string, unknown>, routePaths));
      const gonePaths = new Set(goneRoutes.map((id) => id.slice("route:".length)));
      if (gonePaths.size)
        for (const pg of await storage.listNodes(projectId, base, ["page"])) {
          if (named.includes(pg.id)) continue;
          const c = seoOf(pg.data as Record<string, unknown>).canonical;
          if (c && gonePaths.has(c))
            seoProblems.push({
              level: "error",
              step: "structural",
              code: "seo.canonical",
              nodeId: pg.id,
              message: `Page "${pg.id}" names ${c} as its canonical page, which this change removes. Point its seo.canonical elsewhere in the same change.`,
            });
        }
      if (seoProblems.length) return { ok: false, findings: seoProblems.slice(0, 50), types };
    }
    // Facts and the content policy (M3-5; SPEC §5.3 step 3).
    const factCheck = await checkFacts(projectId, base, named, graph, result.graph, resolveAfter, resolveBefore);
    if (factCheck.errors.length) return { ok: false, findings: factCheck.errors.slice(0, 50), types };
    // Testimonials (M3-14): each cites a consented record from a testimonials collection; pages place approved ones.
    const testimonialProblems = await checkTestimonials(projectId, base, named, graph, result.graph);
    if (testimonialProblems.length) return { ok: false, findings: testimonialProblems.slice(0, 50), types };
    // Deterministic quality (M4-4; SPEC §5.3 step 2), on the pages this change touches.
    const quality = await checkQuality(projectId, base, named, graph, result.graph, resolveAfter, resolveBefore);
    if (quality.errors.length) return { ok: false, findings: quality.errors.slice(0, 50), types };
    const warnings = [
      ...(types.has("theme") || types.has("component") ? [VISUAL_REVIEW] : []),
      ...factCheck.warnings,
      ...quality.warnings.slice(0, 50),
      // Removals (SPEC §9): a page left empty, or without most of what it had, waits for a person.
      ...named.flatMap((id) => {
        const [before, after] = [graph.get(id), result.graph.get(id)];
        return before?.type === "page" && after?.type === "page" ? pageRemovalFindings(id, before.data, after.data) : [];
      }),
    ];
    return { ok: true, classification: classify(ops, (id) => graph.get(id)?.type), types, warnings };
  }

  /**
   * Step 2 (M4-4): accessibility, leftover artifacts, the page budget, and SEO lint, on every page
   * the change touches. A change is held only for what it adds: a finding the page already had
   * before the change is not reported again. policy:quality, when the change sets it, must parse.
   */
  async function checkQuality(
    projectId: Id,
    base: VersionId,
    named: readonly Id[],
    before: ReadonlyMap<Id, GraphNode>,
    after: ReadonlyMap<Id, GraphNode>,
    resolve: CompositeResolver,
    resolveBefore: CompositeResolver,
  ): Promise<{ errors: Finding[]; warnings: Finding[] }> {
    const policyNode = named.includes(QUALITY_POLICY_ID)
      ? after.get(QUALITY_POLICY_ID)
      : await storage.readNode(projectId, base, QUALITY_POLICY_ID);
    let policy: QualityPolicy = {};
    if (policyNode) {
      const parsed = QualityPolicy.safeParse(policyNode.data);
      if (!parsed.success) {
        const i = parsed.error.issues[0];
        return {
          errors: [
            {
              level: "error",
              step: "structural",
              code: "quality.policy",
              nodeId: QUALITY_POLICY_ID,
              message: `${QUALITY_POLICY_ID} ${i?.path.join(".") || "(data)"}: ${i?.message ?? "invalid"}. It holds maxImages, maxEmbeds, and maxDepth only.`,
            },
          ],
          warnings: [],
        };
      }
      policy = parsed.data;
    }
    const pages = named.filter((id) => after.get(id)?.type === "page");
    if (!pages.length) return { errors: [], warnings: [] };
    const others: { id: Id; data: unknown }[] = (await storage.listNodes(projectId, base, ["page"]))
      .filter((n) => !pages.includes(n.id))
      .map((n) => ({ id: n.id, data: n.data }));
    for (const id of pages) others.push({ id, data: after.get(id)?.data });
    // A finding is the same one only at the same place: its code, its instance, and its words.
    const key = (f: Finding) => `${f.code}|${f.instanceId ?? ""}|${f.message}`;
    const warnings: Finding[] = [];
    for (const id of pages) {
      const data = after.get(id)?.data;
      const expanded = expandPage(data, resolve);
      if (expanded.problem) return { errors: [tooLargeToCheck(id, expanded.problem)], warnings: [] };
      const now = [...pageQualityFindings(id, expanded.data, policy), ...seoLintFindings(id, data, others)];
      const prior = before.get(id);
      // How many of each the page had before; a change is held for each one more it makes.
      const had = new Map<string, number>();
      if (prior?.type === "page")
        for (const f of [
          ...pageQualityFindings(id, expandPage(prior.data, resolveBefore).data, policy),
          ...seoLintFindings(id, prior.data, others),
        ])
          had.set(key(f), (had.get(key(f)) ?? 0) + 1);
      for (const f of now) {
        const n = had.get(key(f)) ?? 0;
        if (n > 0) had.set(key(f), n - 1);
        else warnings.push(f);
      }
    }
    return { errors: [], warnings };
  }

  /**
   * Facts (M3-5): fact@1 shows only approved, current facts; a regulated term appears only inside
   * a fact; a combination page is indexed only with enough facts specific to it; and at most the
   * weekly cap of combination pages is published in 7 days. A change to the content policy also
   * lists, as warnings, the pages its terms would now refuse.
   */
  async function checkFacts(
    projectId: Id,
    base: VersionId,
    named: readonly Id[],
    before: ReadonlyMap<Id, GraphNode>,
    after: ReadonlyMap<Id, GraphNode>,
    resolve: CompositeResolver,
    resolveBefore: CompositeResolver,
  ): Promise<{ errors: Finding[]; warnings: Finding[] }> {
    const isFact = (n: GraphNode | undefined) => n?.type === "fact";
    const touchedFacts = named.filter((id) => isFact(before.get(id)) || isFact(after.get(id)));
    const policyTouched = named.includes(CONTENT_POLICY_ID);
    const trees = named.filter((id) => {
      const n = after.get(id);
      return n?.type === "page" || n?.type === "component";
    });
    // A route or redirect the change points elsewhere serves other words at that address.
    const repointed = named.filter((id) => {
      const [b, a] = [before.get(id), after.get(id)];
      return (b?.type === "route" || b?.type === "redirect") && a?.type === b.type && JSON.stringify(a.data) !== JSON.stringify(b.data);
    });
    if (!touchedFacts.length && !policyTouched && !trees.length && !repointed.length) return { errors: [], warnings: [] };

    const nodes = new Map((await storage.listNodes(projectId, base, ["fact", "policy"])).map((n) => [n.id, n]));
    for (const id of named) {
      const n = after.get(id);
      if (n && (n.type === "fact" || n.type === "policy")) nodes.set(id, { id, type: n.type, data: n.data });
      else nodes.delete(id);
    }
    const facts = buildFacts([...nodes.values()], isoDay(now()));
    // The version's composites, with this change's: a fact key can reach fact@1 through a composite's props.
    const components = new Map((await storage.listNodes(projectId, base, ["component"])).map((n) => [n.id, n]));
    const compositesBefore = factComposites(components.values());
    for (const id of named) {
      const n = after.get(id);
      if (n?.type === "component") components.set(id, { id, type: n.type, data: n.data });
      else components.delete(id);
    }
    const composites = factComposites(components.values());
    /** The reference pages use for a composite node, e.g. "marketing.hero@1". */
    const refOf = (n: GraphNode | undefined) => {
      const d = n?.type === "component" ? (n.data as { name?: unknown; version?: unknown }) : undefined;
      return d && typeof d.name === "string" ? `${d.name}@${String(d.version)}` : undefined;
    };
    const errors: Finding[] = facts.findings.filter(
      (f) => f.nodeId !== undefined && (touchedFacts.includes(f.nodeId) || (policyTouched && f.nodeId === CONTENT_POLICY_ID)),
    );

    const holds: Finding[] = [];
    // The backstop: a route or redirect pointed elsewhere waits for a person, as new text would.
    if (backstopActive(facts.policy))
      for (const id of repointed)
        holds.push({
          level: "warning",
          step: "policy",
          code: "policy.review",
          nodeId: id,
          message: `"${id}" now serves other words at its address, and the content policy has a person read what an agent changes before it is published.`,
        });
    for (const id of trees) {
      const n = after.get(id) as GraphNode;
      const data = n.data as Record<string, unknown>;
      const slots = data[TREE_FIELD] as Parameters<typeof factRefs>[0];
      const ref = refOf(n);
      const own = ref ? compositeDefaultRefs(ref, composites) : [];
      // The words as they render: a page with its composites' own text and defaults, and a composite
      // as it shows placed with no props (its tree, its defaults, the composites it nests).
      const expanded =
        n.type === "page"
          ? expandPage(data, resolve)
          : ref
            ? expandPage({ [TREE_FIELD]: { root: [{ id, component: ref, props: {} }] } }, resolve)
            : { data };
      if (expanded.problem) {
        errors.push(tooLargeToCheck(id, expanded.problem));
        continue;
      }
      const shown = expanded.data as Record<string, unknown>;
      errors.push(
        ...factReferenceFindings(id, slots, facts, composites, own),
        ...regulatedFindings(id, shown, facts.policy),
        ...policyTextFindings(id, shown, facts.policy),
      );
      if (n.type === "page") errors.push(...thinFindings(id, data, facts, composites));
      // Uses that read two ways (look-alike letters, text where two pieces meet) hold an agent, for
      // each one more than the node had.
      const prior = before.get(id);
      const priorRef = refOf(prior);
      const was =
        prior?.type === "page"
          ? expandPage(prior.data, resolveBefore).data
          : prior?.type === "component" && priorRef
            ? expandPage({ [TREE_FIELD]: { root: [{ id, component: priorRef, props: {} }] } }, resolveBefore).data
            : undefined;
      holds.push(
        ...unclearPolicyFindings(id, was === undefined ? undefined : policyCounts(was, facts.policy), policyCounts(shown, facts.policy)),
        // The backstop: an agent's change to what it shows waits for a person.
        ...agentTextFindings(id, was, shown, facts.policy, "", { fixed: fixedProps }),
      );
    }
    // A fact that changes (retired, deleted, re-keyed, expired) re-checks the pages that show it.
    const keys = new Set<string>();
    for (const id of touchedFacts)
      for (const n of [before.get(id), after.get(id)]) {
        const key = (n?.data as { key?: unknown } | undefined)?.key;
        if (typeof key === "string") keys.add(key);
      }
    // A composite that changes re-checks the pages and composites that use it.
    const changedRefs = new Set<string>();
    for (const id of named) for (const n of [before.get(id), after.get(id)]) if (refOf(n)) changedRefs.add(refOf(n) as string);
    // A composite that nests a changed one changes with it, so pages using the outer one are re-checked too.
    for (let grew = changedRefs.size > 0; grew;) {
      grew = false;
      for (const n of components.values()) {
        const r = refOf(n);
        const tree = (n.data as Record<string, unknown>)[TREE_FIELD] as Parameters<typeof treeRefs>[0];
        if (r && !changedRefs.has(r) && [...treeRefs(tree)].some((x) => changedRefs.has(x))) {
          changedRefs.add(r);
          grew = true;
        }
      }
    }
    const usesChanged = (slots: Parameters<typeof factRefs>[0]) =>
      changedRefs.size > 0 && [...treeRefs(slots as Parameters<typeof treeRefs>[0])].some((r) => changedRefs.has(r));
    const warnings: Finding[] = [];
    if (keys.size || policyTouched || changedRefs.size) {
      for (const pg of await storage.listNodes(projectId, base, ["page", "component"])) {
        if (named.includes(pg.id)) continue;
        const data = pg.data as Record<string, unknown>;
        const slots = data[TREE_FIELD] as Parameters<typeof factRefs>[0];
        if (keys.size && factRefs(slots, composites).some((r) => keys.has(r.key))) {
          errors.push(...factReferenceFindings(pg.id, slots, facts, composites));
          if (pg.type === "page") errors.push(...thinFindings(pg.id, data, facts, composites));
        } else if (usesChanged(slots)) {
          // A page this change does not touch answers only for what the changed composites do to it:
          // the facts it now reaches through them, and whether they made it thin. A stale fact it
          // places directly is the next change to that page's business, not this one's.
          const through = factRefs(slots, composites).filter((r) => r.component !== undefined && changedRefs.has(r.component));
          errors.push(...factReferenceFindings(pg.id, {}, facts, composites, through));
          if (pg.type === "page" && thinFindings(pg.id, data, facts, compositesBefore).length === 0)
            errors.push(...thinFindings(pg.id, data, facts, composites));
        }
        // The words the changed composites now put on a page nobody edits, whatever else this change
        // touches: each use of a policy term it adds is refused (or, if it reads two ways, held),
        // naming the composite. Uses the page already had are counted, so they hide none.
        if (pg.type === "page" && usesChanged(slots)) {
          const now = expandPage(data, resolve);
          if (now.problem) errors.push(tooLargeToCheck(pg.id, now.problem));
          else {
            const through = `Through the change to ${[...changedRefs].sort().join(", ")}: `;
            const wasData = expandPage(data, resolveBefore).data;
            const was = policyCounts(wasData, facts.policy);
            const is = policyCounts(now.data, facts.policy);
            if (is.tooLarge) errors.push(...policyTextFindings(pg.id, now.data as Record<string, unknown>, facts.policy));
            for (const u of addedUses(was, is))
              if (u.how === "plain")
                errors.push({
                  level: "error",
                  step: "policy",
                  code: u.term.kind === "regulated" ? "fact.required" : u.term.kind === "forbidden" ? "policy.forbidden" : "policy.claim",
                  nodeId: pg.id,
                  message: `${through}${describeUse(pg.id, u)} Fix it in the composite.`,
                });
            holds.push(
              ...unclearPolicyFindings(pg.id, was, is, through),
              ...agentTextFindings(pg.id, wasData, now.data, facts.policy, through, { fixed: fixedProps }),
            );
          }
        }
        if (policyTouched && warnings.length < 20) {
          const shown = (pg.type === "page" ? expandPage(data, resolve).data : data) as Record<string, unknown>;
          for (const f of [...regulatedFindings(pg.id, shown, facts.policy), ...policyTextFindings(pg.id, shown, facts.policy)])
            warnings.push({ ...f, level: "warning", message: `Under the new content policy: ${f.message}` });
        }
      }
    }

    // The weekly cap: combination pages this change publishes, plus those published in 7 days.
    const added = named.filter((id) => {
      const n = after.get(id);
      if (n?.type !== "page" || !combinationOf(n.data as Record<string, unknown>)) return false;
      const was = before.get(id);
      return !was || !combinationOf(was.data as Record<string, unknown>);
    });
    if (added.length) {
      const cap = facts.policy.programmatic?.weeklyCap ?? DEFAULT_WEEKLY_CAP;
      const recent = await combinationsPublishedSince(projectId, new Date(now().getTime() - 7 * 86_400_000));
      if (recent + added.length > cap)
        errors.push({
          level: "error",
          step: "policy",
          code: "programmatic.cap",
          nodeId: added[0] as Id,
          message: `This change adds ${added.length} combination page${added.length === 1 ? "" : "s"}, and ${recent} were published in the last 7 days; the content policy allows ${cap} a week. Publish fewer now, or raise programmatic.weeklyCap.`,
        });
    }
    return { errors, warnings: [...warnings, ...holds.slice(0, 50)] };
  }

  /**
   * embed@1 must use a provider this deployment allows. In a composite, a provider bound to one of
   * its props is allowed only when that prop is an enum whose every option is allowed, so no page
   * using the composite can pick another.
   */
  function embedFindings(
    treeId: Id,
    slots: Record<string, readonly unknown[]> | undefined,
    compositeProps: Record<string, { type?: string; options?: string[] }> | null,
  ): Finding[] {
    const allowed = new Set(deps.embeds ?? []);
    const out: Finding[] = [];
    const add = (instanceId: string, message: string) =>
      out.push({ level: "error", step: "structural", code: "embed.provider", nodeId: treeId, instanceId, message });
    const walk = (list: readonly unknown[]) => {
      for (const raw of list) {
        if (!raw || typeof raw !== "object") continue;
        const inst = raw as { id: string; component: string; props?: Record<string, unknown>; slots?: Record<string, unknown[]> };
        if (inst.component === "embed@1") {
          const p = inst.props?.provider;
          const bound = p && typeof p === "object" && "$prop" in p ? String((p as { $prop: unknown }).$prop) : null;
          if (typeof p === "string" && !allowed.has(p))
            add(
              inst.id,
              `Instance "${inst.id}" (embed@1) uses ${p}, which this site does not allow. Add it to embeds in createEnidApp and enidProxy.`,
            );
          else if (bound !== null && compositeProps) {
            const spec = compositeProps[bound];
            const options = spec?.type === "enum" ? (spec.options ?? []) : null;
            const outside = options ? options.filter((o) => !allowed.has(o)) : null;
            if (!outside || outside.length)
              add(
                inst.id,
                outside
                  ? `Instance "${inst.id}" (embed@1) takes its provider from prop "${bound}", which allows ${outside.join(", ")}, which this site does not allow. Limit the prop's options to allowed providers, or add them to embeds in createEnidApp and enidProxy.`
                  : `Instance "${inst.id}" (embed@1) takes its provider from prop "${bound}", which is not an enum of providers. Make it an enum whose options this site allows.`,
              );
          }
        }
        for (const children of Object.values(inst.slots ?? {})) if (Array.isArray(children)) walk(children);
      }
    };
    for (const list of Object.values(slots ?? {})) if (Array.isArray(list)) walk(list);
    return out;
  }

  /**
   * Testimonials (M3-14). A testimonial being drafted or approved must cite a record that exists in
   * this project, in a testimonials collection, with consent to publish; the record is read here,
   * so a publish after the record was erased is refused. Retiring or deleting one is never blocked
   * by its record. A tree may place only approved testimonials, and a change to a testimonial
   * re-checks the trees that place it.
   */
  async function checkTestimonials(
    projectId: Id,
    base: VersionId,
    named: readonly Id[],
    before: ReadonlyMap<Id, GraphNode>,
    after: ReadonlyMap<Id, GraphNode>,
  ): Promise<Finding[]> {
    const isTestimonial = (n: GraphNode | undefined) => n?.type === "testimonial";
    const slotsOf = (n: GraphNode) => {
      const data = n.data as Record<string, unknown>;
      return data[TREE_FIELD] as Parameters<typeof testimonialRefs>[0];
    };
    const touched = named.filter((id) => isTestimonial(before.get(id)) || isTestimonial(after.get(id)));
    // A composite must name its testimonial directly: a binding would let each page pick one unchecked.
    const bindings: Finding[] = [];
    for (const id of named) {
      const n = after.get(id);
      if (n?.type !== "component") continue;
      const walk = (list: readonly unknown[]) => {
        for (const raw of list) {
          if (!raw || typeof raw !== "object") continue;
          const inst = raw as { id: string; component: string; props?: Record<string, unknown>; slots?: Record<string, unknown[]> };
          if (inst.component === TESTIMONIAL_COMPONENT && typeof inst.props?.testimonial !== "string")
            bindings.push({
              level: "error",
              step: "policy",
              code: "testimonial.binding",
              nodeId: id,
              instanceId: inst.id,
              message: `Composite "${id}" places testimonial@1 "${inst.id}" through a prop. A composite names its testimonial directly; to let pages choose, give the composite an outlet and place testimonial@1 on the page.`,
            });
          for (const children of Object.values(inst.slots ?? {})) if (Array.isArray(children)) walk(children);
        }
      };
      for (const list of Object.values(slotsOf(n) ?? {})) if (Array.isArray(list)) walk(list);
    }
    if (bindings.length) return bindings;
    const trees = named.filter((id) => {
      const n = after.get(id);
      return (n?.type === "page" || n?.type === "component") && testimonialRefs(slotsOf(n)).length > 0;
    });
    if (!touched.length && !trees.length) return [];

    const nodes = new Map((await storage.listNodes(projectId, base, ["testimonial"])).map((n) => [n.id, n]));
    for (const id of named) {
      const n = after.get(id);
      if (n?.type === "testimonial") nodes.set(id, { id, type: n.type, data: n.data });
      else nodes.delete(id);
    }
    const set = buildTestimonials([...nodes.values()]);
    const errors: Finding[] = set.findings.filter((f) => f.nodeId !== undefined && touched.includes(f.nodeId));
    const add = (nodeId: Id, message: string) =>
      errors.push({ level: "error", step: "policy", code: "testimonial.record", nodeId, message });

    const checked = touched.filter((id) => {
      const t = set.testimonials.get(id);
      return t !== undefined && t.status !== "retired";
    });
    if (checked.length && !deps.records) {
      add(checked[0] as Id, "This deployment cannot check testimonials. Pass the records store to changeSetService.");
    } else if (checked.length && deps.records) {
      const collections = new Map<string, CollectionData>();
      const collectionNodes = new Map((await storage.listNodes(projectId, base, ["collection"])).map((n) => [n.id, n.data as unknown]));
      for (const id of named) {
        const n = after.get(id);
        if (n?.type === "collection") collectionNodes.set(id, n.data);
        else if (before.get(id)?.type === "collection") collectionNodes.delete(id);
      }
      for (const data of collectionNodes.values()) {
        const c = CollectionData.safeParse(data);
        if (c.success) collections.set(c.data.name, c.data);
      }
      for (const id of checked) {
        const t = set.testimonials.get(id) as { record: string };
        const record = await deps.records.getRecord(projectId, t.record);
        const problem = recordProblem(record, record ? (collections.get(record.collection) ?? null) : null);
        if (problem) add(id, `Testimonial "${id}": ${problem}`);
      }
    }

    for (const id of trees) errors.push(...testimonialReferenceFindings(id, slotsOf(after.get(id) as GraphNode), set));
    if (touched.length)
      for (const n of await storage.listNodes(projectId, base, ["page", "component"])) {
        if (named.includes(n.id)) continue;
        const slots = slotsOf({ type: n.type, data: n.data as JsonObject });
        if (testimonialRefs(slots).some((r) => touched.includes(r.testimonial)))
          errors.push(...testimonialReferenceFindings(n.id, slots, set));
      }
    return errors;
  }

  async function checkAssets(
    projectId: Id,
    base: VersionId,
    named: readonly Id[],
    before: ReadonlyMap<Id, GraphNode>,
    after: ReadonlyMap<Id, GraphNode>,
  ): Promise<Finding[]> {
    const isTree = (n: GraphNode | undefined) => n?.type === "page" || n?.type === "component";
    const touchedAssets = named.filter((id) => before.get(id)?.type === "asset" || after.get(id)?.type === "asset");
    const trees = named.filter((id) => isTree(after.get(id)) && JSON.stringify(after.get(id)?.data).includes(ASSET_PATH));
    if (!touchedAssets.length && !trees.length) return [];
    const out: Finding[] = [];
    const add = (nodeId: Id, code: string, message: string) => out.push({ level: "error", step: "structural", code, message, nodeId });
    const assets = new Map<string, AssetData>();
    const nodes = new Map((await storage.listNodes(projectId, base, ["asset"])).map((n) => [n.id, n.data as unknown]));
    for (const id of named) {
      const n = after.get(id);
      if (n?.type === "asset") nodes.set(id, n.data);
      else nodes.delete(id);
    }
    for (const [id, data] of nodes) {
      const a = AssetData.safeParse(data);
      if (a.success) assets.set(a.data.blob, a.data);
      else if (touchedAssets.includes(id)) {
        const i = a.error.issues[0];
        add(
          id,
          "asset.invalid",
          `Asset "${id}" ${i?.path.join(".") || "(data)"}: ${i?.message ?? "not valid"}. Use the asset operation an upload returns.`,
        );
      }
    }
    for (const id of touchedAssets) {
      const n = after.get(id);
      if (n?.type !== "asset") continue;
      const a = AssetData.safeParse(n.data);
      if (!a.success) continue;
      const stored = deps.blobs ? await deps.blobs.getBlob(projectId, a.data.blob) : null;
      if (!stored)
        add(
          id,
          "asset.missing",
          `Asset "${id}" names a file that was never uploaded to this project. Upload it first (POST /_enid/api/uploads).`,
        );
      else if (stored.type !== a.data.type || stored.width !== a.data.width || stored.height !== a.data.height)
        add(
          id,
          "asset.mismatch",
          `Asset "${id}" says ${a.data.type} ${a.data.width}×${a.data.height}, but the file is ${stored.type} ${stored.width}×${stored.height}. Use the values the upload returned.`,
        );
    }
    for (const id of trees) out.push(...assetFindings(id, after.get(id)?.data, assets));
    // Removing or changing an asset re-checks the pages and composites that link to it.
    const changed = new Set(
      touchedAssets
        .flatMap((id) => [before.get(id), after.get(id)].map((n) => (n?.data as { blob?: unknown } | undefined)?.blob))
        .filter((b) => typeof b === "string"),
    );
    if (changed.size)
      for (const n of await storage.listNodes(projectId, base, ["page", "component"])) {
        if (named.includes(n.id)) continue;
        const text = JSON.stringify(n.data);
        if ([...changed].some((b) => text.includes(`${ASSET_PATH}${String(b)}`))) out.push(...assetFindings(n.id, n.data, assets));
      }
    return out;
  }

  /** Combination pages added by change sets published since a time, from the version history. */
  async function combinationsPublishedSince(projectId: Id, since: Date): Promise<number> {
    if (!deps.history) return 0;
    const seen = new Set<Id>();
    let n = 0;
    for (const v of await deps.history.listVersions(projectId, 500)) {
      if (Date.parse(v.createdAt) < since.getTime()) break; // newest first
      if (!v.changeSetId || seen.has(v.changeSetId)) continue;
      seen.add(v.changeSetId);
      const cs = await changeSets.getChangeSet(projectId, v.changeSetId);
      if (cs?.status !== "published") continue;
      for (const op of cs.ops)
        if (
          (op.op === "createNode" && op.type === "page" && combinationOf(op.data as Record<string, unknown>)) ||
          (op.op === "setField" && op.path[0] === "combination")
        )
          n++;
    }
    return n;
  }

  /**
   * decide() for one capability, with the actor's current context. changeSetTainted is the stored
   * change set's mark (M4-2), passed at every approval and publish decision, never from input.
   * hasWarnings (M4-4) comes from the validation just run, never from the caller or the stored
   * findings: an agent's change with a warning waits for a person.
   */
  function decideFor(
    ctx: PolicyContext | null,
    capability: Capability,
    c: Classification,
    changeSetTainted = false,
    warnings: readonly Finding[] = [],
    approvalWithoutSignIn = false,
  ): PolicyDecision {
    if (!ctx) return { decision: "deny", reason: "unknown_actor" };
    const hasWarnings = warnings.some((w) => w.level === "warning");
    return decide({
      ...ctx,
      approvalWithoutSignIn,
      capability,
      classification: c,
      ...(changeSetTainted ? { changeSetTainted: true } : {}),
      ...(hasWarnings ? { hasWarnings: true } : {}),
    });
  }

  /** Approving a waiting change set: decided as publishing it, and only for a person who is signed in. */
  const decideApproval = (
    ctx: PolicyContext | null,
    by: ActorRef,
    c: Classification,
    tainted: boolean,
    warnings: readonly Finding[] = [],
  ) => decideFor(ctx, "publish", c, tainted, warnings, by.type !== "user" || by.token !== undefined);

  async function audit(
    projectId: Id,
    ctx: PolicyContext | null,
    ref: ActorRef,
    action: string,
    d: PolicyDecision,
    extra: Partial<AuditEvent> = {},
  ) {
    await storage.appendAudit({
      at: now().toISOString(),
      projectId,
      actor: ctx?.actor ?? { type: ref.type, id: ref.id },
      action,
      decision: d.decision,
      reason: d.reason,
      ...extra,
    });
  }

  /** The listed change sets whose publish decision for this caller, from their stored classification, is `as`. */
  async function listedAs(projectId: Id, by: ActorRef, items: readonly ChangeSetSummary[], as: (d: PolicyDecision) => boolean) {
    const out = new Set<Id>();
    for (const item of items) {
      const c: Classification = { ...item.classification, routing: false };
      const ctx = await policy.policyContext(projectId, by, c);
      const warnings: Finding[] = item.findings.items
        .filter((f) => f.level === "warning")
        .map((f) => ({ level: "warning", step: "quality", code: f.code, message: f.message }));
      const d =
        item.status === "awaiting_approval"
          ? decideApproval(ctx, by, c, item.tainted, warnings)
          : decideFor(ctx, "publish", c, item.tainted, warnings);
      if (as(d)) out.add(item.id);
    }
    return out;
  }

  async function load(projectId: Id, id: Id) {
    const cs = await changeSets.getChangeSet(projectId, id);
    if (!cs) throw new ChangeSetError("changeset.missing", `Change set ${id} is not in project ${projectId}. Check the id.`);
    return cs;
  }

  /** The named nodes of one version, for carrying operations from it or to it. */
  async function nodesAt(projectId: Id, version: VersionId, ids: readonly Id[]): Promise<Graph> {
    const out = new Map<Id, GraphNode>();
    for (const id of ids) {
      const n = await storage.readNode(projectId, version, id);
      if (n) out.set(id, { type: n.type, data: n.data as JsonObject });
    }
    return out;
  }

  /** The version an earlier preview made of this change set as it is now, among the latest, so a link opened twice makes one. */
  async function previewed(projectId: Id, cs: ChangeSetRecord): Promise<VersionId | null> {
    const recent = (await deps.history?.listVersions(projectId, 200)) ?? [];
    return recent.find((v) => v.changeSetId === cs.id && v.parent === cs.baseVersion)?.id ?? null;
  }

  /** The path of the first page these operations touch, as a version has it; the home page when they touch none with an address. */
  async function touchedPath(projectId: Id, version: VersionId, ops: readonly Operation[]): Promise<string> {
    const routes = (await storage.listNodes(projectId, version, ["route"])).filter((r) => !isParamRoute(r.id.slice("route:".length)));
    for (const { nodeId } of ops) {
      const route = routes.find((r) => r.id === nodeId || (r.data as { page?: unknown }).page === nodeId);
      if (route) return route.id.slice("route:".length) || "/";
    }
    return "/";
  }

  /** Why a change set that is not approved cannot be published, and what to do. */
  async function notApproved(projectId: Id, id: Id): Promise<ChangeSetError> {
    const cs = await load(projectId, id);
    // A release that marked a change set published before its version was live stopped in between,
    // or is still running beside this one, during an upgrade, and about to put it live.
    return new ChangeSetError(
      "changeset.state",
      cs.status === "published" && !cs.resultVersion
        ? `Change set ${id} is marked published, but there is no record that it was ever live. If an upgrade is in progress, it may still be on its way: wait a minute, then check the site. Propose the same operations again only if the change is not there.`
        : `Change set ${id} is ${cs.status}; only an approved change set can be published.`,
    );
  }

  /**
   * SPEC §5.4. The change set stays approved until publishChange, which writes its version, moves
   * the pointer, marks it published, and audits it in one step. A process that stops anywhere
   * before that leaves it approved, and of two runners only one gets through.
   * acting: the person publishing now (publishAs), with their session. When they are the change
   * set's principal, the second authorization check reads their live session too, so a session-
   * aware policy (Enid Auth) sees a recent sign-in as step-up and a revoked session as none (plan
   * P6). Anyone else, or no one (a runner), is checked as the stored principal, as before.
   */
  async function publishApproved(projectId: Id, id: Id, env: Environment, acting?: ActorRef): Promise<PublishResult> {
    const cs = await load(projectId, id);
    if (cs.status !== "approved") throw await notApproved(projectId, id);
    // Out of "approved", unless another runner took it out first.
    const settle = async (to: ChangeSetStatus, update?: ChangeSetUpdate) => {
      if (!(await changeSets.transitionChangeSet(projectId, id, ["approved"], to, update))) throw await notApproved(projectId, id);
    };
    const principal = cs.decidedBy ? parseActorKey(cs.decidedBy) : cs.actor;
    // The principal's own live reference when it is the one publishing; never another actor's.
    const checkAs = acting && acting.type === principal.type && acting.id === principal.id ? acting : principal;
    const conflict = async (clashing: Id[], finding: Finding): Promise<PublishResult> => {
      await settle("conflict", { findings: [finding] });
      await audit(projectId, null, principal, "change.publish", { decision: "deny", reason: "conflict" }, { changeSetId: id });
      return { status: "conflict", with: clashing };
    };

    for (let attempt = 1; attempt <= attempts; attempt++) {
      const current = await storage.getPublishedVersion(projectId, env);
      if (!current) throw new ChangeSetError("project.empty", `Project ${projectId} has no ${env} version. Bootstrap the project first.`);

      let ops = cs.ops;
      if (cs.baseVersion !== current) {
        const since = (await storage.changeSetsSince(projectId, cs.baseVersion, current)).filter((s) => s.id !== id);
        const clashing = since.filter((s) => conflicts(cs.classification.touched, s.touched)).map((s) => s.id);
        if (clashing.length)
          return conflict(clashing, {
            level: "error",
            step: "structural",
            code: "conflict",
            message: `Another change to the same part of the site was published first (${clashing.join(", ")}). Propose this change again against the current version.`,
          });
        // Rebase onto what is live, then validate again.
        const named = [...new Set(ops.map((op) => op.nodeId))];
        const rebased = rebaseOperations(await nodesAt(projectId, cs.baseVersion, named), await nodesAt(projectId, current, named), ops);
        if (!rebased.ok) {
          const node = rebased.finding.nodeId;
          const there = since.filter((s) => s.touched.some((k) => k.split("#", 1)[0] === node)).map((s) => s.id);
          return conflict(there, rebased.finding);
        }
        ops = rebased.ops;
      }

      const v = await validate(projectId, current, ops);
      if (!v.ok) {
        await settle("invalid", { findings: v.findings, baseVersion: current });
        await audit(
          projectId,
          null,
          principal,
          "change.publish",
          { decision: "deny", reason: `invalid:${v.findings[0]?.code}` },
          { changeSetId: id },
        );
        return { status: "invalid", findings: v.findings };
      }

      // Authorization is checked again with the principal's current grants (SPEC §5.4 step 2).
      const ctx = await policy.policyContext(projectId, checkAs, v.classification);
      const d = decideFor(ctx, "publish", v.classification, cs.tainted, [...v.warnings, ...carried(cs)]);
      if (d.decision !== "allow") {
        const frozen = d.reason === "project_frozen"; // it stays approved, for when the project is not
        // Whoever approves it sees why it was held, and approves and previews it as it was held:
        // on the version that is live, with its operations as they apply there.
        const why = [...v.warnings, ...carried(cs)];
        if (!frozen)
          await settle("awaiting_approval", {
            baseVersion: current,
            ops,
            classification: stored(v.classification),
            findings: why,
            checks: checksOf(why),
          });
        await audit(projectId, ctx, principal, "change.publish", d, { changeSetId: id });
        if (frozen) throw new PolicyDeniedError(d.reason);
        return { status: "awaiting_approval", reason: d.reason };
      }

      // One agent publish at a time (R2-2): while the last one is watched, the next stays approved, so a
      // break has one cause and can be rolled back. A person's publish never waits. It is asked with
      // `current`, which publishChange swaps from: a publish that lands in between is met on the retry.
      const publisher = acting ?? principal;
      if (publisher.type !== "user" && publisher.type !== "system" && (await deps.watch?.holds?.(env, current)))
        return { status: "approved", busy: true, watching: true };

      const classification = stored(v.classification);
      const r = await changeSets.publishChange({
        projectId,
        changeSetId: id,
        env,
        base: current,
        ops,
        classification,
        checks: checksOf(v.warnings),
        // The environment is the target, so the weekly report (M3-12) can tell production from staging.
        audit: {
          at: now().toISOString(),
          projectId,
          actor: ctx?.actor ?? { type: principal.type, id: principal.id },
          action: "change.publish",
          decision: d.decision,
          reason: d.reason,
          changeSetId: id,
          target: env,
        },
      });
      if (r.status === "not_approved") throw await notApproved(projectId, id);
      // Another publish moved the pointer first; start again from the conflict check.
      if (r.status === "moved") continue;

      const { version } = r;
      // Step 7: start the watch. The change is live, so a failure here is audited, never thrown.
      if (deps.watch) {
        const live: ChangeSetRecord = { ...cs, ops, status: "published", resultVersion: version, baseVersion: current, classification };
        await deps.watch.published(live, env, version, current).catch(async (e: unknown) => {
          const reason = `watch_failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
          await audit(
            projectId,
            null,
            principal,
            "watch.start",
            { decision: "deny", reason },
            { changeSetId: id, versionId: version, target: env },
          );
          // Live and unwatched: the owner hears of it at once, never only from the audit.
          await deps
            .notify?.({
              kind: "watch_breach",
              summary: `Change set ${id} is live on ${env}, but its watch could not start, so nothing will roll it back. Check the site, and roll back with enid rollback if needed.`,
              changeSetId: id,
              link: "/_enid/approvals",
            })
            .catch(() => undefined);
        });
      }
      return { status: "published", version };
    }
    return { status: "approved", busy: true };
  }

  return {
    async propose(input: unknown, by: ActorRef): Promise<ProposeResult> {
      const parsed = ProposeInput.safeParse(input);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const detail = issue ? `${issue.path.join(".") || "(proposal)"}: ${issue.message}` : "invalid";
        throw new ChangeSetError(
          "input.invalid",
          `The proposal does not match the contract (${detail}). Send only projectId, intent, ops, and base; classification is computed, never supplied.`,
        );
      }
      const { projectId, intent, ops } = parsed.data;
      const evidence = parsed.data.evidence ?? [];
      const base = parsed.data.base ?? (await storage.getPublishedVersion(projectId, "production"));
      if (!base) throw new ChangeSetError("project.empty", `Project ${projectId} has no published version. Bootstrap the project first.`);

      const v = await validate(projectId, base, ops);
      const c = v.ok ? v.classification : NO_CLASSIFICATION;
      const ctx = await policy.policyContext(projectId, by, c);
      // A change set is marked (rule 5) when its proposer's run is tainted, or when it comes from
      // outside: an external agent's or a linked app's words are untrusted content (rule 9).
      const tainted = ctx?.tainted === true || fromOutside(by);
      // The proposing run's cost so far (M4-6 history): what this change cost to make.
      const costUsd = by.type === "agent" && by.runId && deps.runCost ? await deps.runCost(projectId, by.runId).catch(() => null) : null;

      // Proposing needs the write capability of every node type the change touches.
      const caps = [...new Set([...v.types].map((t) => CAPABILITY_BY_TYPE[t]))];
      const write = strictest((caps.length ? caps : (["pages.write"] as Capability[])).map((cap) => decideFor(ctx, cap, c)));
      if (write.decision === "deny") {
        await audit(projectId, ctx, by, "change.propose", write);
        throw new PolicyDeniedError(write.reason);
      }

      if (!v.ok) {
        const id = await changeSets.createChangeSet({
          projectId,
          baseVersion: base,
          actor: storedActor(by),
          intent,
          ops,
          status: "invalid",
          classification: stored(c),
          findings: v.findings,
          tainted,
          evidence,
          checks: checksOf(v.findings),
          costUsd,
        });
        await audit(
          projectId,
          ctx,
          by,
          "change.propose",
          { decision: "allow", reason: `invalid:${v.findings[0]?.code ?? "structural"}` },
          { changeSetId: id },
        );
        return { id, status: "invalid", findings: v.findings, reason: "invalid" };
      }

      // Step 4, model review: its warning holds the change like any other (and is kept with it).
      const reviewed = await modelReviewFinding(projectId, base, ops, by, c);
      if (reviewed.length) v.warnings.push(...reviewed);
      // Can the author publish it themselves? If not, or if it asked to be held, it waits for someone who can.
      const pub = decideFor(ctx, "publish", c, tainted, v.warnings);
      const held = parsed.data.hold === true;
      const status: ChangeSetStatus = !held && write.decision === "allow" && pub.decision === "allow" ? "approved" : "awaiting_approval";
      const reason = write.decision !== "allow" ? write.reason : pub.decision !== "allow" ? pub.reason : held ? "held" : pub.reason;
      const id = await changeSets.createChangeSet({
        projectId,
        baseVersion: base,
        actor: storedActor(by),
        intent,
        ops,
        status,
        classification: stored(c),
        findings: v.warnings,
        tainted,
        evidence,
        checks: checksOf(v.warnings),
        costUsd,
      });
      await audit(projectId, ctx, by, "change.propose", status === "approved" ? pub : { decision: "require_approval", reason }, {
        changeSetId: id,
      });
      if (status === "awaiting_approval" && c.riskClass === "security" && deps.notify)
        await deps
          .notify({
            kind: "security_waiting",
            summary: `Security change ${id}, proposed by ${by.type} ${by.id}, waits for a person.`,
            // The author's words travel apart from the summary, so the digest can remove contacts and mark taint.
            intent,
            tainted,
            changeSetId: id,
            link: "/_enid/approvals",
          })
          .catch(() => undefined);
      return { id, status, findings: v.warnings, reason };
    },

    /**
     * A dry run of propose (M4-3, E14, T-09): the same parsing, validation, model review, and
     * decision for this caller, returning the status the change would get and its findings. It
     * stores nothing (no change set, no version) and publishes nothing; it is audited.
     */
    async check(input: unknown, by: ActorRef): Promise<{ status: ChangeSetStatus; findings: Finding[]; reason: string }> {
      const parsed = ProposeInput.safeParse(input);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const detail = issue ? `${issue.path.join(".") || "(proposal)"}: ${issue.message}` : "invalid";
        throw new ChangeSetError(
          "input.invalid",
          `The proposal does not match the contract (${detail}). Send only projectId, intent, ops, base, and evidence.`,
        );
      }
      const { projectId, ops } = parsed.data;
      const base = parsed.data.base ?? (await storage.getPublishedVersion(projectId, "production"));
      if (!base) throw new ChangeSetError("project.empty", `Project ${projectId} has no published version. Bootstrap the project first.`);
      const v = await validate(projectId, base, ops);
      const c = v.ok ? v.classification : NO_CLASSIFICATION;
      const ctx = await policy.policyContext(projectId, by, c);
      const tainted = ctx?.tainted === true || fromOutside(by);
      const caps = [...new Set([...v.types].map((t) => CAPABILITY_BY_TYPE[t]))];
      const write = strictest((caps.length ? caps : (["pages.write"] as Capability[])).map((cap) => decideFor(ctx, cap, c)));
      if (write.decision === "deny") {
        await audit(projectId, ctx, by, "change.check", write);
        throw new PolicyDeniedError(write.reason);
      }
      if (!v.ok) {
        await audit(projectId, ctx, by, "change.check", { decision: "allow", reason: "would_be_invalid" });
        return { status: "invalid", findings: v.findings, reason: "invalid" };
      }
      v.warnings.push(...(await modelReviewFinding(projectId, base, ops, by, c)));
      const pub = decideFor(ctx, "publish", c, tainted, v.warnings);
      const held = parsed.data.hold === true;
      const status: ChangeSetStatus = !held && write.decision === "allow" && pub.decision === "allow" ? "approved" : "awaiting_approval";
      const reason = write.decision !== "allow" ? write.reason : pub.decision !== "allow" ? pub.reason : held ? "held" : pub.reason;
      await audit(projectId, ctx, by, "change.check", { decision: "allow", reason: `would_be_${status}` });
      return { status, findings: v.warnings, reason };
    },

    /** A change set, for anyone who may read the graph. */
    async get(projectId: Id, id: Id, by: ActorRef): Promise<ChangeSetRecord> {
      const ctx = await policy.policyContext(projectId, by, NO_CLASSIFICATION);
      const d = decideFor(ctx, "graph.read", NO_CLASSIFICATION);
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      return load(projectId, id);
    },

    /**
     * Commits an open change set to an unpublished version for preview (enid preview), once for each
     * version it is made against, and says which page to open: the first one it touches. Needs what
     * proposing it needs, and the step-up itself where a proposal would wait for one: proposing only
     * stores the change, and this makes a version of it. Nothing is published, and the version
     * appears in the history with the change set's intent.
     */
    async preview(projectId: Id, id: Id, by: ActorRef): Promise<{ version: VersionId; path: string }> {
      const cs = await load(projectId, id);
      if (!["approved", "awaiting_approval"].includes(cs.status)) {
        throw new ChangeSetError("changeset.state", `Change set ${id} is ${cs.status}; only an open change set can be previewed.`);
      }
      const v = await validate(projectId, cs.baseVersion, cs.ops);
      if (!v.ok)
        throw new ChangeSetError("changeset.invalid", `Change set ${id} no longer validates: ${v.findings[0]?.message ?? "invalid"}`);
      const ctx = await policy.policyContext(projectId, by, v.classification);
      const caps = [...new Set([...v.types].map((t) => CAPABILITY_BY_TYPE[t]))];
      const proposing = strictest(
        (caps.length ? caps : (["pages.write"] as Capability[])).map((cap) => decideFor(ctx, cap, v.classification)),
      );
      const write: PolicyDecision =
        proposing.reason === "step_up_to_publish" ? { decision: "deny", reason: "step_up_required" } : proposing;
      if (write.decision === "deny") {
        await audit(projectId, ctx, by, "change.preview", write, { changeSetId: id });
        throw new PolicyDeniedError(write.reason);
      }
      const version = (await previewed(projectId, cs)) ?? (await storage.commit(projectId, cs.baseVersion, id, cs.ops));
      await audit(
        projectId,
        ctx,
        by,
        "change.preview",
        { decision: "allow", reason: write.reason },
        { changeSetId: id, versionId: version },
      );
      return { version, path: await touchedPath(projectId, version, cs.ops) };
    },

    /**
     * Publish on request of a caller (the operator API, the CLI, MCP): the caller must be allowed to
     * publish this change now, and publish then decides again for the change's principal.
     */
    async publishAs(projectId: Id, id: Id, env: Environment, by: ActorRef): Promise<PublishResult> {
      const cs = await load(projectId, id);
      const v = await validate(projectId, cs.baseVersion, cs.ops);
      const c: Classification = v.ok ? v.classification : { ...cs.classification, routing: true };
      const ctx = await policy.policyContext(projectId, by, c);
      const d = decideFor(ctx, "publish", c, cs.tainted, v.ok ? [...v.warnings, ...carried(cs)] : []);
      if (d.decision !== "allow") {
        await audit(projectId, ctx, by, "change.publish", d, { changeSetId: id });
        throw new PolicyDeniedError(d.reason);
      }
      return publishApproved(projectId, id, env, by);
    },

    async approve(projectId: Id, id: Id, by: ActorRef): Promise<{ status: ChangeSetStatus }> {
      const cs = await load(projectId, id);
      if (cs.status !== "awaiting_approval") {
        throw new ChangeSetError(
          "changeset.state",
          `Change set ${id} is ${cs.status}; only a change set awaiting approval can be approved.`,
        );
      }
      const v = await validate(projectId, cs.baseVersion, cs.ops);
      if (!v.ok) {
        // Only someone who may decide this change may mark it invalid: decided with its stored
        // classification, as reject() does, before anything changes.
        const c: Classification = { ...cs.classification, routing: true };
        const ctx = await policy.policyContext(projectId, by, c);
        const d = decideApproval(ctx, by, c, cs.tainted);
        if (d.decision !== "allow") {
          await audit(projectId, ctx, by, "change.approve", { decision: "deny", reason: d.reason }, { changeSetId: id });
          throw new PolicyDeniedError(d.reason);
        }
        await changeSets.transitionChangeSet(projectId, id, ["awaiting_approval"], "invalid", { findings: v.findings });
        return { status: "invalid" };
      }
      const ctx = await policy.policyContext(projectId, by, v.classification);
      const d = decideApproval(ctx, by, v.classification, cs.tainted, [...v.warnings, ...carried(cs)]);
      if (d.decision !== "allow") {
        await audit(projectId, ctx, by, "change.approve", { decision: "deny", reason: d.reason }, { changeSetId: id });
        throw new PolicyDeniedError(d.reason);
      }
      if (!(await changeSets.transitionChangeSet(projectId, id, ["awaiting_approval"], "approved", { decidedBy: principalKey(by) }))) {
        throw new ChangeSetError("changeset.state", `Change set ${id} changed while it was being approved. Reload it and try again.`);
      }
      await audit(projectId, ctx, by, "change.approve", d, { changeSetId: id });
      return { status: "approved" };
    },

    /**
     * The change sets waiting in one open status, newest first, a page at a time (M4-5), for anyone
     * who may read the graph. Each row says what changes, why, who proposed it, whether it is
     * tainted, its findings, and where to preview it.
     */
    async list(
      projectId: Id,
      by: ActorRef,
      query: { status?: OpenStatus; limit?: number; cursor?: string | null } = {},
    ): Promise<{ items: ChangeSetSummary[]; next: string | null }> {
      const ctx = await policy.policyContext(projectId, by, NO_CLASSIFICATION);
      const d = decideFor(ctx, "graph.read", NO_CLASSIFICATION);
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
      const status = query.status ?? "awaiting_approval";
      if (!OPEN_STATUSES.includes(status))
        throw new ChangeSetError(
          "changeset.list",
          `List change sets that are ${OPEN_STATUSES.join(" or ")}; ${String(status)} is not open.`,
        );
      let page: ChangeSetPage;
      try {
        page = await changeSets.listOpen(projectId, {
          status,
          limit: query.limit ?? 20,
          ...(query.cursor ? { cursor: query.cursor } : {}),
        });
      } catch (e) {
        if (e instanceof Error && /cursor/.test(e.message)) throw new ChangeSetError("changeset.list", e.message);
        throw e;
      }
      return { items: page.items.map(summarizeChangeSet), next: page.next };
    },

    /**
     * Which of the listed change sets this caller may approve or reject, decided as approve() would
     * with each one's stored classification, taint, and warnings. For the approvals page's buttons
     * only: every action is decided again when it is taken.
     */
    async mayDecide(projectId: Id, by: ActorRef, items: readonly ChangeSetSummary[]): Promise<Set<Id>> {
      return listedAs(projectId, by, items, (d) => d.decision === "allow");
    },

    /** The listed change sets decide() refuses this caller only for want of a recent sign-in, decided as mayDecide does. */
    async mayDecideAfterSignIn(projectId: Id, by: ActorRef, items: readonly ChangeSetSummary[]): Promise<Set<Id>> {
      return listedAs(projectId, by, items, (d) => d.reason === "step_up_required");
    },

    async reject(projectId: Id, id: Id, by: ActorRef, input: RejectInput): Promise<{ status: ChangeSetStatus }> {
      const rejection = parseRejection(input);
      const cs = await load(projectId, id);
      const v = await validate(projectId, cs.baseVersion, cs.ops);
      // A change that no longer validates keeps its stored classification, as publishAs does: never
      // the empty one, which would let an agent reject what nobody may publish.
      const c: Classification = v.ok ? v.classification : { ...cs.classification, routing: true };
      const ctx = await policy.policyContext(projectId, by, c);
      // Who may reject is who may publish it: with its warnings and its taint, as at approval.
      const d = decideFor(ctx, "publish", c, cs.tainted, v.ok ? [...v.warnings, ...carried(cs)] : []);
      if (d.decision !== "allow") {
        await audit(projectId, ctx, by, "change.reject", { decision: "deny", reason: d.reason }, { changeSetId: id });
        throw new PolicyDeniedError(d.reason);
      }
      if (
        !(await changeSets.transitionChangeSet(projectId, id, ["awaiting_approval", "approved"], "rejected", {
          decidedBy: principalKey(by),
          rejection,
          outcome: { kind: "rejected", at: now().toISOString(), rejection: rejection.kind },
        }))
      ) {
        throw new ChangeSetError(
          "changeset.state",
          `Change set ${id} is ${cs.status}; only a change set awaiting approval or approved can be rejected.`,
        );
      }
      await audit(
        projectId,
        ctx,
        by,
        "change.reject",
        { decision: "allow", reason: `${rejection.kind}: ${rejection.reason}`.slice(0, 500) },
        { changeSetId: id },
      );
      if (deps.onRejected)
        await deps
          .onRejected(
            { ...cs, status: "rejected", classification: v.ok ? stored(v.classification) : cs.classification, rejection },
            rejection,
          )
          .catch((e: unknown) =>
            audit(
              projectId,
              null,
              by,
              "autonomy.demote",
              { decision: "deny", reason: `demote_failed: ${String(e).slice(0, 200)}` },
              { changeSetId: id },
            ),
          );
      return { status: "rejected" };
    },

    /** SPEC §5.4. The change set is claimed first, so two runners cannot publish it twice. */
    async publish(projectId: Id, id: Id, env: Environment): Promise<PublishResult> {
      return publishApproved(projectId, id, env);
    },
  };
}

export type ChangeSetService = ReturnType<typeof changeSetService>;
