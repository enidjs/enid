/**
 * Enid Auth in the browser, for apps that build their own sign-in UI (@enidjs/identity-react uses
 * it): typed calls to the /_enid/auth/ routes, the WebAuthn JSON conversions, and the per-session
 * token sent from the __Host-enid-csrf cookie. Runs only in a browser. Nothing here keeps a secret:
 * an email link's token is read from the URL fragment and passed straight to the server.
 */

export interface AuthResult {
  ok: boolean;
  status: number;
  /** Where to go next (a same-site path), when the server says. */
  next?: string;
  /** What to show the person, when refused. */
  error?: string;
  reason?: string;
  /** Where to re-authenticate, for step_up_required. */
  stepUp?: string;
  /** Shown once: new recovery codes. */
  recoveryCodes?: string[];
  message?: string;
}

export interface AuthClientOptions {
  /** Default: the page's own fetch. */
  fetch?: typeof fetch;
  /** Default: navigator.credentials. */
  credentials?: Pick<CredentialsContainer, "get" | "create">;
  /** Default: document.cookie. */
  cookie?: () => string;
}

const b64urlToBuf = (s: string): ArrayBuffer => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out.buffer;
};
const bufToB64url = (buf: ArrayBuffer): string => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

type Json = Record<string, unknown>;

export function authClient(options: AuthClientOptions = {}) {
  const f = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const cookie = options.cookie ?? (() => document.cookie);
  const creds = () => options.credentials ?? navigator.credentials;
  const csrf = () => /(?:^|; )__Host-enid-csrf=([A-Za-z0-9_-]{43})/.exec(cookie())?.[1] ?? "";

  async function post(route: string, body: Json = {}): Promise<AuthResult & { body: Json }> {
    // No per-session token yet (a page of the host's that never loaded an Enid page): /me sets it.
    if (!csrf()) await f("/_enid/auth/me", { credentials: "same-origin" }).catch(() => undefined);
    const r = await f(`/_enid/auth/${route}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Enid-CSRF": csrf() },
      body: JSON.stringify(body),
    });
    const json = ((await r.json().catch(() => ({}))) ?? {}) as Json;
    return {
      ok: r.ok,
      status: r.status,
      body: json,
      ...(typeof json.next === "string" ? { next: json.next } : {}),
      ...(typeof json.error === "string" ? { error: json.error } : {}),
      ...(typeof json.reason === "string" ? { reason: json.reason } : {}),
      ...(typeof json.stepUp === "string" ? { stepUp: json.stepUp } : {}),
      ...(typeof json.message === "string" ? { message: json.message } : {}),
      ...(Array.isArray(json.recoveryCodes) ? { recoveryCodes: json.recoveryCodes.map(String) } : {}),
    };
  }
  const strip = (r: AuthResult & { body: Json }): AuthResult => {
    const { body, ...rest } = r;
    void body;
    return rest;
  };

  function assertionJSON(c: PublicKeyCredential): Json {
    const res = c.response as AuthenticatorAssertionResponse;
    return {
      id: c.id,
      rawId: bufToB64url(c.rawId),
      type: c.type,
      authenticatorAttachment: c.authenticatorAttachment ?? null,
      clientExtensionResults: c.getClientExtensionResults(),
      response: {
        clientDataJSON: bufToB64url(res.clientDataJSON),
        authenticatorData: bufToB64url(res.authenticatorData),
        signature: bufToB64url(res.signature),
        userHandle: res.userHandle ? bufToB64url(res.userHandle) : null,
      },
    };
  }
  function attestationJSON(c: PublicKeyCredential): Json {
    const res = c.response as AuthenticatorAttestationResponse;
    return {
      id: c.id,
      rawId: bufToB64url(c.rawId),
      type: c.type,
      authenticatorAttachment: c.authenticatorAttachment ?? null,
      clientExtensionResults: c.getClientExtensionResults(),
      response: {
        clientDataJSON: bufToB64url(res.clientDataJSON),
        attestationObject: bufToB64url(res.attestationObject),
        transports: typeof res.getTransports === "function" ? res.getTransports() : [],
      },
    };
  }
  const creation = (o: Json): PublicKeyCredentialCreationOptions => {
    const user = o.user as Json;
    return {
      ...(o as unknown as PublicKeyCredentialCreationOptions),
      challenge: b64urlToBuf(String(o.challenge)),
      user: { ...(user as unknown as PublicKeyCredentialUserEntity), id: b64urlToBuf(String(user.id)) },
      excludeCredentials: ((o.excludeCredentials as Json[] | undefined) ?? []).map((c) => ({
        ...(c as unknown as PublicKeyCredentialDescriptor),
        id: b64urlToBuf(String(c.id)),
      })),
    };
  };

  return {
    /** Signs in with a passkey; on success the session cookie is set and `next` says where to go. */
    async signInWithPasskey(next = "/"): Promise<AuthResult> {
      const o = await post("passkey/sign-in/options");
      if (!o.ok) return strip(o);
      const publicKey = o.body.publicKey as Json;
      const credential = (await creds().get({
        publicKey: {
          ...(publicKey as unknown as PublicKeyCredentialRequestOptions),
          challenge: b64urlToBuf(String(publicKey.challenge)),
          allowCredentials: [],
        },
      })) as PublicKeyCredential | null;
      if (!credential) return { ok: false, status: 0, error: "The passkey was not used." };
      return strip(await post("passkey/sign-in/verify", { credential: assertionJSON(credential), next }));
    },
    /** Adds a passkey to the signed-in account. A step_up_required result carries `stepUp`. */
    async addPasskey(label?: string): Promise<AuthResult> {
      const o = await post("passkey/register/options");
      if (!o.ok) return strip(o);
      const credential = (await creds().create({ publicKey: creation(o.body.publicKey as Json) })) as PublicKeyCredential | null;
      if (!credential) return { ok: false, status: 0, error: "The passkey was not made." };
      return strip(await post("passkey/register/verify", { credential: attestationJSON(credential), ...(label ? { label } : {}) }));
    },
    /** Asks for an email link (or, with intent "recover", email recovery). The answer is the same whoever the address is. */
    emailStart: async (email: string, intent: "sign_in" | "recover" = "sign_in", next?: string) =>
      strip(await post("email/start", { email, intent, ...(next ? { next } : {}) })),
    /** Uses the email link this page was opened with (#t=...), removing it from the address bar first. */
    async emailVerifyFromLocation(next?: string): Promise<AuthResult> {
      const m = /^#t=(enid_e_[A-Za-z0-9_-]{43})$/.exec(location.hash);
      if (location.hash) history.replaceState(null, "", location.pathname + location.search);
      if (!m) return { ok: false, status: 0, error: "This link is not complete. Open it from the message again." };
      return strip(await post("email/verify", { token: m[1] as string, ...(next ? { next } : {}) }));
    },
    recoveryCode: async (code: string) => strip(await post("recovery/verify", { code })),
    signOut: async () => strip(await post("sign-out")),
    signOutEverywhere: async () => strip(await post("sessions/revoke", { all: true })),
    /** The signed-in account, or null. */
    async me(): Promise<{
      account: { id: string; kind: "staff" | "visitor"; role: string | null; email: string | null; displayName: string };
    } | null> {
      const r = await f("/_enid/auth/me", { credentials: "same-origin" });
      return r.ok ? ((await r.json()) as never) : null;
    },
  };
}
export type AuthClient = ReturnType<typeof authClient>;
