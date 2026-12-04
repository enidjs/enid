/**
 * A site running Enid Auth in memory, for the handler tests: a memory store with a movable clock,
 * a mailer that keeps what it sends, a cookie jar per browser, and the software authenticator.
 */
import type { AuditEvent } from "@enidjs/core";
import { ROLE_CAPABILITIES } from "@enidjs/server";
import { enidAuth, memoryIdentityStore, type EnidAuthConfig } from "../src/index";
import { fromBase64url } from "../src/webauthn/bytes";
import { Authenticator, type Passkey } from "./authenticator";

export const ORIGIN = "https://site.example";
export const SECRET = "s".repeat(40);
const CSRF = "c".repeat(43);

export function site(over: Partial<EnidAuthConfig> = {}) {
  let t = Date.parse("2026-12-01T12:00:00.000Z");
  const now = () => t;
  const store = memoryIdentityStore({ now });
  const audit: AuditEvent[] = [];
  const mail: { to: string; subject: string; text: string }[] = [];
  const pending: Promise<unknown>[] = [];
  const auth = enidAuth({
    projectId: "site",
    store,
    rp: { id: "site.example", origins: [ORIGIN], name: "Site" },
    siteUrl: ORIGIN,
    audit: async (e) => void audit.push(e),
    roleCapabilities: ROLE_CAPABILITIES,
    mailer: { send: async (m) => void mail.push(m) },
    visitors: { signUp: true },
    ownerSecret: SECRET,
    defer: (p) => void pending.push(p),
    now,
    ...over,
  });
  const authenticator = new Authenticator("site.example", ORIGIN);
  return {
    auth,
    store,
    audit,
    mail,
    authenticator,
    /** Moves both clocks: the store's and the limiters'. */
    advance(ms: number) {
      t += ms;
    },
    /** Waits for deferred work (the email request's lookup and mail). */
    settle: async () => {
      while (pending.length) await pending.shift();
    },
  };
}
export type Site = ReturnType<typeof site>;

/** A browser: its cookies, and requests made from this site's own pages. */
export class Browser {
  jar = new Map<string, string>();
  constructor(
    readonly s: Site,
    readonly address = "203.0.113.7",
  ) {}

  private cookieHeader(extra: Record<string, string> = {}) {
    const all = { "__Host-enid-csrf": CSRF, ...Object.fromEntries(this.jar), ...extra };
    return Object.entries(all)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const h: Record<string, string> = {
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      cookie: this.cookieHeader(),
      "x-enid-csrf": CSRF,
      "user-agent": "Mozilla/5.0 (Test)",
      ...headers,
    };
    if (body !== undefined) h["content-type"] = "application/json";
    const r = await this.s.auth.handle(
      new Request(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? null : JSON.stringify(body) }),
      {
        address: this.address,
      },
    );
    if (!r) throw new Error(`no route for ${path}`);
    for (const c of r.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const eq = (pair as string).indexOf("=");
      const name = (pair as string).slice(0, eq);
      const value = (pair as string).slice(eq + 1);
      if (/Max-Age=0\b/.test(c) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return r;
  }
  post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    this.request("POST", `/_enid/auth/${path}`, body, headers);
  get = (path: string) => this.request("GET", `/_enid/auth/${path}`);
  /** The Request a host route would see from this browser (for the adapter). */
  asRequest(path = "/_enid/approvals") {
    return new Request(`${ORIGIN}${path}`, { headers: { cookie: this.cookieHeader() } });
  }
}

/** The fragment token of the last link in the last message to `to`. */
export function linkToken(s: Site, to?: string): string {
  const m = [...s.mail].reverse().find((x) => to === undefined || x.to === to);
  const t = /#t=(enid_e_[A-Za-z0-9_-]{43})/.exec(m?.text ?? "")?.[1];
  if (!t) throw new Error(`no link in mail to ${to}`);
  return t;
}

/** Owner enrollment by secret, end to end: the owner's browser and passkey, and their recovery codes. */
export async function enrollOwner(s: Site, b = new Browser(s)) {
  const invite = await b.post("owner/invite", undefined, { "x-enid-owner-secret": SECRET });
  if (invite.status !== 201) throw new Error(`invite: ${invite.status} ${await invite.text()}`);
  const { url } = (await invite.json()) as { url: string };
  const token = url.split("#t=")[1] as string;
  const passkey = await enrollWith(s, b, token);
  return { browser: b, ...passkey };
}

export async function enrollWith(s: Site, b: Browser, token: string, alg: -7 | -8 | -257 = -7) {
  const options = await b.post("enroll/options", { token });
  if (options.status !== 200) throw new Error(`enroll/options: ${options.status} ${await options.text()}`);
  const { publicKey } = (await options.json()) as { publicKey: { challenge: string; user: { id: string } } };
  const made = await s.authenticator.create(publicKey.challenge, fromBase64url(publicKey.user.id, 64), alg);
  const done = await b.post("enroll/verify", { token, credential: made.response, displayName: "Olive" });
  if (done.status !== 201) throw new Error(`enroll/verify: ${done.status} ${await done.text()}`);
  const { recoveryCodes } = (await done.json()) as { recoveryCodes: string[] };
  return { passkey: made.passkey as Passkey, recoveryCodes, accountId: publicKey.user.id };
}

/** A passkey sign-in from this browser. */
export async function signIn(s: Site, b: Browser, passkey: Passkey, faults = {}) {
  const options = await b.post("passkey/sign-in/options");
  const { publicKey } = (await options.json()) as { publicKey: { challenge: string } };
  return b.post("passkey/sign-in/verify", {
    credential: await s.authenticator.get(passkey, publicKey.challenge, faults),
    next: "/_enid/approvals",
  });
}

/** Adds a passkey from this browser's session. */
export async function addPasskey(s: Site, b: Browser) {
  const options = await b.post("passkey/register/options");
  if (options.status !== 200) return options;
  const { publicKey } = (await options.json()) as { publicKey: { challenge: string; user: { id: string } } };
  const made = await s.authenticator.create(publicKey.challenge, fromBase64url(publicKey.user.id, 64));
  return b.post("passkey/register/verify", { credential: made.response, label: "Laptop" });
}
