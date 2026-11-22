/**
 * Authentication boundary (BUILD_PLAN M1-8; SPEC §12, decision D9).
 *
 * The framework does not own authentication. An AuthAdapter maps the host's session to an Actor
 * with a role; authorization stays in decide(). Requests are typed by the little this needs
 * (headers), so core stays host-agnostic.
 */
import type { Actor } from "./contracts";

/** The part of a web Request an AuthAdapter may read. */
export interface RequestHeaders {
  headers: { get(name: string): string | null };
}

export interface Session {
  actor: Actor;
  /** When the user last proved who they are (ISO time). Recent enough means step-up. */
  authenticatedAt?: string;
}

export interface AuthAdapter {
  /**
   * The signed-in actor for this request, or null. Derive identity only from the host's verified
   * session; never from a header or field the client can set freely.
   */
  authenticate(request: RequestHeaders): Promise<Session | null>;
  /**
   * Step-up hook (BUILD_PLAN M2-5): where this request's user re-authenticates when a change needs
   * a recent sign-in. Responses refused with "step_up_required" carry it, so a UI or the CLI can
   * send the user there and retry. Return a same-site path or the host's sign-in URL.
   */
  stepUpUrl?(request: RequestHeaders): string | null;
}

/** How recent a sign-in must be to count as step-up for sensitive changes. */
export const STEP_UP_WINDOW_MS = 10 * 60 * 1000;

export function isSteppedUp(session: Session, now: Date = new Date()): boolean {
  if (!session.authenticatedAt) return false;
  const at = Date.parse(session.authenticatedAt);
  return Number.isFinite(at) && at <= now.getTime() && now.getTime() - at <= STEP_UP_WINDOW_MS;
}
