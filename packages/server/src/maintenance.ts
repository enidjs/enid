/**
 * The API Maintenance agent's cases, for people (M4-13): GET /_enid/api/maintenance lists them,
 * GET /_enid/api/maintenance/<id> reads one whole, and POST /_enid/api/maintenance/<id>/approve or
 * /decline decides a code case. Approving opens its pull request through the host's code-change
 * port; approving an approved case whose pull request did not open tries again.
 *
 * - Reading needs analytics.read.
 * - Deciding is modules.write on a rung-6 code change, through decide(): an editor is refused,
 *   an owner or admin needs a recent sign-in (step-up), and an agent is never allowed (decide()
 *   asks for a person's approval, which is not this). Every decision is audited, refusals too.
 * - A frozen project refuses every decision, as every other write does (frozenAware).
 * - Nothing here merges or deploys. The port opens a pull request from a new branch; a person
 *   reviews and merges it.
 * - One opening at a time per case in this process; across processes the port's contract holds
 *   (CodeChanges.openPullRequest is idempotent per branch, and a case's branch is fixed by its key).
 */
import {
  decide,
  decisionProblems,
  listLimit,
  pullRequestDraft,
  type ActorRef,
  type AuditEvent,
  type Classification,
  type CodeChanges,
  type Id,
  type MaintenanceCase,
  type MaintenanceStore,
  type PolicyContextProvider,
  type ProjectControl,
} from "@enidjs/core";
import { PolicyDeniedError } from "./changesets";
import { frozenAware } from "./policy";

const READ: Classification = { rung: 0, riskClass: "content", destructive: false, routing: false, touched: [] };
/** Opening a pull request changes the site's code: a module is rung 6, and its class is code. */
const OPEN_PR: Classification = { rung: 6, riskClass: "code", destructive: false, routing: false, touched: [] };

/** A request the case API cannot do as asked; the message says what to do instead. */
export class MaintenanceError extends Error {
  override name = "MaintenanceError";
  constructor(
    readonly status: 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}

export interface MaintenanceServiceDeps {
  cases: MaintenanceStore;
  policy: PolicyContextProvider;
  /** Where the freeze is read, on every decision. */
  control: ProjectControl;
  audit: (event: AuditEvent) => Promise<void>;
  /** The host's code-change port. Without one, an approved case waits until there is one. */
  code?: Pick<CodeChanges, "openPullRequest"> | null;
  now?: () => Date;
}

/** A case in a list: the test's and the fix's files by path only (a get returns them whole). */
export type CaseSummary = Omit<MaintenanceCase, "test" | "fix"> & {
  test: { kind: "file"; path: string } | Exclude<MaintenanceCase["test"], { kind: "file" }>;
  fix: { files: { path: string }[] } | null;
};

const summary = (c: MaintenanceCase): CaseSummary => ({
  ...c,
  test: c.test?.kind === "file" ? { kind: "file", path: c.test.path } : c.test,
  fix: c.fix ? { files: c.fix.files.map((f) => ({ path: f.path })) } : null,
});

export function maintenanceService(deps: MaintenanceServiceDeps) {
  const policy = frozenAware(deps.policy, deps.control);
  const now = deps.now ?? (() => new Date());
  /** Cases whose pull request this process is opening now: a second approval waits for none. */
  const opening = new Set<string>();

  async function read(projectId: Id, by: ActorRef) {
    const ctx = await policy.policyContext(projectId, by, READ);
    const d = ctx
      ? decide({ ...ctx, capability: "analytics.read", classification: READ })
      : { decision: "deny" as const, reason: "unknown_actor" };
    if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);
  }

  const notFound = (id: Id) => new MaintenanceError(404, `No maintenance case ${id} in this project. List them at /_enid/api/maintenance.`);

  async function open(projectId: Id, c: MaintenanceCase, actor: AuditEvent["actor"]): Promise<MaintenanceCase> {
    if (!deps.code)
      throw new MaintenanceError(
        409,
        "The case is approved, but this site has no code-change port to open its pull request. Give createEnidApp a codeChanges port, then approve it again.",
      );
    const draft = pullRequestDraft(c);
    if (!draft)
      throw new MaintenanceError(409, "This case has no pull request to open: only an approved code case with a test file has one.");
    const slot = `${projectId}|${c.id}`;
    if (opening.has(slot))
      throw new MaintenanceError(409, "This case's pull request is being opened now. Read the case again in a moment.");
    opening.add(slot);
    try {
      const failed = async (reason: string, message: string) => {
        await deps.audit({
          at: now().toISOString(),
          projectId,
          actor,
          action: "maintenance.pr_failed",
          target: c.id,
          decision: "deny",
          reason,
        });
        return new MaintenanceError(502, `${message} The case stays approved: approve it again to retry.`);
      };
      let url: unknown;
      try {
        ({ url } = await deps.code.openPullRequest(draft));
      } catch {
        // The port's own error text can carry an upstream response or an address with credentials:
        // it is not returned or audited. The host's logs have it.
        throw await failed("port_error", "The code-change port did not open the pull request.");
      }
      const address = { status: "pr_opened" as const, pullRequest: typeof url === "string" ? url : "" };
      if (decisionProblems(address).length)
        throw await failed("port_bad_url", "The code-change port answered without an https:// address of at most 500 characters.");
      if (!(await deps.cases.decideMaintenanceCase(projectId, c.id, address)))
        throw new MaintenanceError(409, "The case changed while its pull request was opened. Read it again.");
      await deps.audit({ at: now().toISOString(), projectId, actor, action: "maintenance.pr_opened", target: c.id, decision: "allow" });
      return (await deps.cases.getMaintenanceCase(projectId, c.id)) ?? c;
    } finally {
      opening.delete(slot);
    }
  }

  return {
    async list(projectId: Id, by: ActorRef, query: { limit?: number } = {}): Promise<{ cases: CaseSummary[] }> {
      await read(projectId, by);
      return { cases: (await deps.cases.listMaintenanceCases(projectId, listLimit(query.limit ?? 50, 200))).map(summary) };
    },

    async get(projectId: Id, by: ActorRef, id: Id): Promise<MaintenanceCase> {
      await read(projectId, by);
      const c = await deps.cases.getMaintenanceCase(projectId, id);
      if (!c) throw notFound(id);
      return c;
    },

    /** A person's decision on a code case. Approving opens its pull request (or retries one that did not open). */
    async decide(projectId: Id, by: ActorRef, id: Id, decision: "approve" | "decline"): Promise<MaintenanceCase> {
      const ctx = await policy.policyContext(projectId, by, OPEN_PR);
      const d = ctx
        ? decide({ ...ctx, capability: "modules.write", classification: OPEN_PR })
        : { decision: "deny" as const, reason: "unknown_actor" };
      const actor = ctx?.actor ?? { type: by.type, id: by.id };
      const action = decision === "approve" ? "maintenance.approve" : "maintenance.decline";
      await deps.audit({ at: now().toISOString(), projectId, actor, action, target: id, decision: d.decision, reason: d.reason });
      // Only an outright allow: an agent's require_approval asks for a person; it is not one.
      if (d.decision !== "allow") throw new PolicyDeniedError(d.reason);

      const c = await deps.cases.getMaintenanceCase(projectId, id);
      if (!c) throw notFound(id);
      const decidedBy = `${actor.type}:${actor.id}`.slice(0, 200);
      if (decision === "decline") {
        if (!(await deps.cases.decideMaintenanceCase(projectId, id, { status: "declined", decidedBy })))
          throw new MaintenanceError(409, `Only a case waiting for a person (code_waiting) can be declined; this one is ${c.status}.`);
        return (await deps.cases.getMaintenanceCase(projectId, id)) ?? c;
      }
      if (c.status === "code_waiting") {
        if (!(await deps.cases.decideMaintenanceCase(projectId, id, { status: "approved", decidedBy })))
          throw new MaintenanceError(409, "The case changed while it was approved. Read it again.");
      } else if (c.status !== "approved")
        throw new MaintenanceError(409, `Only a code case waiting for a person (code_waiting) can be approved; this one is ${c.status}.`);
      const approved = await deps.cases.getMaintenanceCase(projectId, id);
      if (!approved) throw notFound(id);
      return open(projectId, approved, actor);
    },
  };
}

export type MaintenanceService = ReturnType<typeof maintenanceService>;
