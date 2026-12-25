"use client";
/**
 * Sign-in components for Enid Auth (Enid Identity Phase 1, plan Task 5.2), for apps that put sign-in
 * inside their own design instead of using /_enid/sign-in. They only call the /_enid/auth/ routes
 * (through @enidjs/auth/browser), render everything as React text (never raw HTML), and keep no
 * secret: the passkey stays in the authenticator, and the session in an HttpOnly cookie.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { authClient, type AuthClient } from "@enidjs/auth/browser";

type Account = NonNullable<Awaited<ReturnType<AuthClient["me"]>>>["account"];

export type SessionState = { status: "loading" } | { status: "signed-out" } | { status: "signed-in"; account: Account };

/** The signed-in account, read from /_enid/auth/me; refresh() reads it again. */
export function useEnidSession(client?: AuthClient): SessionState & { refresh: () => void } {
  const c = useMemo(() => client ?? authClient(), [client]);
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    c.me().then(
      (me) => live && setState(me ? { status: "signed-in", account: me.account } : { status: "signed-out" }),
      () => live && setState({ status: "signed-out" }),
    );
    return () => {
      live = false;
    };
  }, [c, n]);
  return { ...state, refresh: useCallback(() => setN((x) => x + 1), []) };
}

/** A same-site path only, like the server's safeNext: no "//", no backslash, no control characters. */
// eslint-disable-next-line no-control-regex -- control characters are what it refuses
export const SAME_SITE_PATH = /^\/(?![/\\])[^\\\u0000-\u001f\u007f]*$/;
function go(next: string | undefined) {
  window.location.assign(next !== undefined && SAME_SITE_PATH.test(next) ? next : "/");
}

export interface PasskeySignInProps {
  /** A same-site path to go to after signing in. Default "/". */
  next?: string;
  children?: ReactNode;
  client?: AuthClient;
  className?: string;
}

/** A button that signs in with a passkey, then goes to `next`. */
export function PasskeySignIn({ next = "/", children = "Sign in with a passkey", client, className }: PasskeySignInProps) {
  const c = useMemo(() => client ?? authClient(), [client]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className={className}>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          c.signInWithPasskey(next)
            .then((r) => (r.ok ? go(r.next) : setError(r.error ?? "That sign-in did not work.")))
            .catch(() => setError("The passkey was not used. Try again."))
            .finally(() => setBusy(false));
        }}
      >
        {children}
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

export interface EmailSignInProps {
  next?: string;
  client?: AuthClient;
  className?: string;
  /** Offer email recovery (staff: the link works after 24 hours). */
  allowRecovery?: boolean;
}

/** A form that asks for an email link. Whatever the address, it says the same thing. */
export function EmailSignIn({ next, client, className, allowRecovery = false }: EmailSignInProps) {
  const c = useMemo(() => client ?? authClient(), [client]);
  const [email, setEmail] = useState("");
  const [lost, setLost] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <form
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        c.emailStart(email, lost ? "recover" : "sign_in", next).then(
          (r) => setMessage(r.message ?? r.error ?? null),
          () => setMessage("Something went wrong. Try again."),
        );
      }}
    >
      <label>
        Email address
        <input type="email" required maxLength={254} autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      {allowRecovery ? (
        <label>
          <input type="checkbox" checked={lost} onChange={(e) => setLost(e.target.checked)} /> I lost my passkey
        </label>
      ) : null}
      <button type="submit">Email me a link</button>
      {message ? <p role="status">{message}</p> : null}
    </form>
  );
}

/** A button that signs this browser out, then goes to `next`. When that did not work it stays, and says so. */
export function SignOut({
  next = "/",
  children = "Sign out",
  client,
  everywhere = false,
}: {
  next?: string;
  children?: ReactNode;
  client?: AuthClient;
  everywhere?: boolean;
}) {
  const c = useMemo(() => client ?? authClient(), [client]);
  const [message, setMessage] = useState("");
  const leave = async () => {
    setMessage("");
    const r = await (everywhere ? c.signOutEverywhere() : c.signOut()).catch(() => null);
    if (r?.ok) go(next);
    else setMessage(r?.error ?? "You may still be signed in. Try again.");
  };
  return (
    <>
      <button type="button" onClick={() => void leave()}>
        {children}
      </button>
      {message ? <p role="alert">{message}</p> : null}
    </>
  );
}

export { authClient, type AuthClient };
