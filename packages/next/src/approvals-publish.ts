/**
 * What the approvals page's Approve, Publish, and Approve and publish buttons do, and what each
 * result means for the person who pressed one.
 *
 * Nothing is decided here. Each step is the change-set service's own (approve, publishAs) with the
 * person's live session, so decide() rules on the approval, on the publish, and again under the
 * publish, as it does for the API. A refusal (PolicyDeniedError) before anything has changed is
 * thrown to the caller; one after the approval is told as it is: approved, and not live.
 */
import type { ActorRef } from "@enidjs/core";
import { ChangeSetError, PolicyDeniedError, type ChangeSetService, type Environment, type PublishResult } from "@enidjs/server";
import type { ApprovalsNotice } from "./approvals";

export type Outcome =
  /** Done: the page's notice for it. */
  { done: "published" | "approved" } | { status: number; notice: ApprovalsNotice };

interface Target {
  changeSets: ChangeSetService;
  projectId: string;
  id: string;
  by: ActorRef;
  env: Environment;
}

const told = (id: string, status: number, text: string): Outcome => ({ status, notice: { kind: "error", text, about: id } });
const SIGN_IN = "step_up_required";
const LATER = "It is under “Approved, not live yet”";

const invalid = (id: string, why: string | undefined): Outcome =>
  told(
    id,
    409,
    `Not published: this change no longer fits the site as it is now${why ? ` (${why})` : ""}. Ask for it to be proposed again.`,
  );

const held = (id: string): Outcome =>
  told(
    id,
    409,
    "Not published: the site has changed since this was approved, and a check now warns about what it would do. Read what it says below, then press “Approve and publish” if you still want it.",
  );

function said(id: string, r: PublishResult): Outcome {
  switch (r.status) {
    case "published":
      return { done: "published" };
    case "conflict":
      return told(
        id,
        409,
        "Not published: another change to the same part of the site went live first. This one is closed, so nothing newer is overwritten. Ask for it to be proposed again.",
      );
    case "invalid":
      return invalid(id, r.findings[0]?.message);
    case "awaiting_approval":
      if (r.reason === "warnings") return held(id);
      return told(
        id,
        409,
        r.reason === SIGN_IN
          ? "Not published: the approval it had was not yours, and a change like this has to be approved by the person who publishes it. It waits for a person again: read it, then press “Approve and publish”, and it goes live."
          : "Not published: whoever approved it may no longer approve a change like this, so it waits for a person again. Read it, then press “Approve and publish”.",
      );
    case "approved":
      return told(
        id,
        409,
        `Approved, but not live: other changes were being published at the same moment. ${LATER}: press Publish there to try again.`,
      );
  }
}

/** Approve, and leave it for someone to publish. */
export async function approveOnly({ changeSets, projectId, id, by }: Target): Promise<Outcome> {
  const r = await changeSets.approve(projectId, id, by);
  if (r.status !== "invalid") return { done: "approved" };
  return invalid(id, (await changeSets.get(projectId, id, by)).findings.find((f) => f.level === "error")?.message);
}

/** Publish what is already approved. */
export async function publishApproved({ changeSets, projectId, id, by, env }: Target): Promise<Outcome> {
  return said(id, await changeSets.publishAs(projectId, id, env, by));
}

/**
 * Approve, then publish. A change someone has approved meanwhile is published as it is; when that
 * approval does not stand for this person's publish, it is approved as them, as they asked. One held
 * because a check now warns about it is shown to them again instead.
 */
export async function approveAndPublish(target: Target): Promise<Outcome> {
  const { changeSets, projectId, id, by, env } = target;
  const read = await changeSets.get(projectId, id, by);
  if (read.status === "approved") {
    const r = await changeSets.publishAs(projectId, id, env, by);
    // Only an approval that was not theirs is made good by this press. A change held for what it
    // would do to the site as it is now has something new to read first.
    if (r.status !== "awaiting_approval" || r.reason !== SIGN_IN) return said(id, r);
    const known = new Set(read.findings.map((f) => f.code));
    if ((await changeSets.get(projectId, id, by)).findings.some((f) => !known.has(f.code))) return held(id);
  }
  const approved = await approveOnly(target);
  if (!("done" in approved)) return approved;
  try {
    return await publishApproved(target);
  } catch (e) {
    if (e instanceof PolicyDeniedError && e.reason !== SIGN_IN)
      return told(
        id,
        403,
        e.reason === "project_frozen"
          ? `Approved, but not live: the site is frozen. ${LATER}: publish it there once an owner unfreezes the site.`
          : `Approved, but not live: publishing was refused (${e.reason}). ${LATER}.`,
      );
    if (e instanceof ChangeSetError && !(e instanceof PolicyDeniedError))
      return told(id, 409, `Approved, but not published by you: ${e.message}`);
    throw e;
  }
}
