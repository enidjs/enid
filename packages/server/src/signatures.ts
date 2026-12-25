/**
 * Signed requests between sites: RFC 9421 HTTP Message Signatures with Ed25519, and RFC 9530
 * Content-Digest (BUILD_PLAN M4-8; SPEC §11.3; threats T-20 and T-21). Security-critical: change
 * only with tests.
 *
 * One profile, and nothing else is accepted. A signed request carries:
 *
 *   Content-Digest:  sha-256=:<base64>:
 *   Signature-Agent: "https://hotel.example"
 *   Signature-Input: enid=("@method" "@target-uri" "content-digest" "signature-agent");created=1766448000;
 *                    expires=1766448060;nonce="<22 characters>";keyid="<thumbprint>";alg="ed25519";tag="enid-site"
 *   Signature:       enid=:<base64>:
 *
 * - All four components are always signed, so the method, the full address (which names the
 *   receiving site), the body, and the sender cannot be changed. An empty body has a digest too.
 * - Every parameter is required, once. The tag keeps a signature made for another protocol from
 *   counting here.
 * - The address is checked against the receiver's own configured address, never a Host header, so a
 *   request signed for one site is refused by every other.
 *
 * This file is syntax, time, and mathematics. Whose key it is, and whether the request was seen
 * before, is peers.ts.
 */
import { SIGNATURE_LIMITS, siteDomain } from "@enidjs/core";

const LABEL = "enid";
const TAG = "enid-site";
/** What is signed, in the one order used. */
const COVERED = '("@method" "@target-uri" "content-digest" "signature-agent")';
/** Longer header values are refused before they are read: a real one is under 600 characters. */
const MAX_HEADER = 2048;

export type SignatureProblem =
  "not_signed" | "malformed" | "body_changed" | "wrong_address" | "expired" | "not_yet_valid" | "validity_too_long";

export class SignatureError extends Error {
  override name = "SignatureError";
  constructor(
    readonly code: SignatureProblem,
    message: string,
  ) {
    super(message);
  }
}

/** A request as it is signed and checked. The body is the exact bytes sent. */
export interface SignableRequest {
  method: string;
  /** The full address, https://site.example/path?query. */
  url: string;
  body: Uint8Array;
}

export interface ReceivedRequest extends SignableRequest {
  headers: { get(name: string): string | null };
}

/**
 * Signs with the site's active key, which never leaves the signer. It names the key to `data`,
 * since the key's id is part of what is signed: a rotation cannot come between the two.
 */
export type SiteSigner = (data: (keyId: string) => Uint8Array) => Promise<Uint8Array>;

const encoder = new TextEncoder();
const subtle = () => globalThis.crypto.subtle;
const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const plain = (bytes: Uint8Array) => new Uint8Array(bytes); // over a plain ArrayBuffer, as WebCrypto's types want
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await subtle().digest("SHA-256", plain(bytes)));

/** Decodes base64 only when it is the one way to write those bytes; null otherwise. */
function fromB64(text: string): Uint8Array | null {
  try {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    return toB64(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}

/** The Content-Digest header (RFC 9530) for a body. */
export const contentDigest = async (body: Uint8Array): Promise<string> => `sha-256=:${toB64(await sha256(body))}:`;

/** SHA-256 in hex. */
export const sha256Hex = async (bytes: Uint8Array): Promise<string> =>
  [...(await sha256(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The signature base (RFC 9421 §2.5): what is signed, line by line, ending with the parameters. */
const signatureBase = (v: { method: string; uri: string; digest: string; agent: string }, params: string): Uint8Array =>
  encoder.encode(
    [
      `"@method": ${v.method.toUpperCase()}`,
      `"@target-uri": ${v.uri}`,
      `"content-digest": ${v.digest}`,
      `"signature-agent": ${v.agent}`,
      `"@signature-params": ${params}`,
    ].join("\n"),
  );

/** An address as signed: no fragment, and written the one way the URL standard writes it. */
function targetUri(address: string): string {
  const url = new URL(address);
  url.hash = "";
  return url.href;
}

/**
 * The headers that sign a request as this site. `from` is the site's own public address. The
 * signature is valid for `validSeconds` (default 60, at most 300) and works once: the nonce is random.
 */
export async function signRequest(
  request: SignableRequest,
  options: { from: string; signer: SiteSigner; now?: () => Date; validSeconds?: number },
): Promise<{ headers: Record<string, string>; nonce: string; requestHash: string }> {
  const domain = siteDomain(options.from);
  if (!domain)
    throw new SignatureError(
      "malformed",
      `This site cannot sign as "${options.from.slice(0, 200)}". Set its public address, such as https://example.com, with no port or path.`,
    );
  const valid = options.validSeconds ?? 60;
  if (!Number.isInteger(valid) || valid < 1 || valid > SIGNATURE_LIMITS.maxValiditySeconds)
    throw new SignatureError(
      "validity_too_long",
      `validSeconds is a whole number from 1 to ${SIGNATURE_LIMITS.maxValiditySeconds}, not ${valid}.`,
    );
  const digest = await contentDigest(request.body);
  const agent = `"https://${domain}"`;
  const created = Math.floor((options.now?.() ?? new Date()).getTime() / 1000);
  const nonce = toB64(globalThis.crypto.getRandomValues(new Uint8Array(16)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  let params = "";
  let base = new Uint8Array(0);
  const signature = await options.signer((keyId) => {
    params = `${COVERED};created=${created};expires=${created + valid};nonce="${nonce}";keyid="${keyId}";alg="ed25519";tag="${TAG}"`;
    base = plain(signatureBase({ method: request.method, uri: targetUri(request.url), digest, agent }, params));
    return base;
  });
  return {
    headers: {
      "content-digest": digest,
      "signature-agent": agent,
      "signature-input": `${LABEL}=${params}`,
      signature: `${LABEL}=:${toB64(signature)}:`,
    },
    nonce,
    requestHash: await sha256Hex(base),
  };
}

/** A signature whose form, time, address, and body digest are right. Whose it is has not been checked yet. */
export interface ReadSignature {
  /** The domain the request says it is from. A claim, until the signature verifies with that domain's key. */
  claimedPeer: string;
  keyId: string;
  created: number;
  expires: number;
  nonce: string;
  signature: Uint8Array;
  /** The signature base. */
  signed: Uint8Array;
  requestHash: string;
}

const PARAMS =
  /^;created=(\d{1,12});expires=(\d{1,12});nonce="([A-Za-z0-9_-]{16,128})";keyid="([A-Za-z0-9_-]{43})";alg="ed25519";tag="enid-site"$/;
const BAD_INPUT =
  `Signature-Input must be one signature: ${LABEL}=${COVERED};created=<seconds>;expires=<seconds>;nonce="<16 to 128 characters>";` +
  `keyid="<key id>";alg="ed25519";tag="${TAG}".`;

/**
 * Reads the signature of a request sent to `site` (this site's own public address): everything
 * that can be checked without the sender's key. Throws SignatureError with what to fix.
 */
export async function readSignature(request: ReceivedRequest, options: { site: string; now?: () => Date }): Promise<ReadSignature> {
  const header = (name: string): string => {
    const v = request.headers.get(name);
    if (v === null)
      throw new SignatureError(
        "not_signed",
        `The ${name} header is missing. Sign the request: RFC 9421 with Ed25519, as the Site identity guide (site-identity.md) shows.`,
      );
    if (v.length > MAX_HEADER) throw new SignatureError("malformed", `The ${name} header is longer than ${MAX_HEADER} characters.`);
    return v;
  };
  const input = header("signature-input");
  const signatureHeader = header("signature");
  const digest = header("content-digest");
  const agent = header("signature-agent");

  // One label, one form. A second signature, another label, or a repeated header does not match.
  const start = `${LABEL}=${COVERED}`;
  const m = input.startsWith(start) ? PARAMS.exec(input.slice(start.length)) : null;
  if (!m) throw new SignatureError("malformed", BAD_INPUT);
  const sig = new RegExp(`^${LABEL}=:([A-Za-z0-9+/]{86}==):$`).exec(signatureHeader);
  const signature = sig ? fromB64(sig[1] as string) : null;
  if (!signature) throw new SignatureError("malformed", `Signature must be ${LABEL}=:<the 64-byte signature in base64>:.`);
  const from = /^"(https:\/\/[a-z0-9.-]{1,253})"$/.exec(agent)?.[1];
  const claimedPeer = from ? siteDomain(from) : null;
  if (!claimedPeer || `https://${claimedPeer}` !== from)
    throw new SignatureError(
      "malformed",
      'Signature-Agent must be the sending site\'s address in quotes, such as "https://hotel.example".',
    );

  const created = Number(m[1]);
  const expires = Number(m[2]);
  const { maxValiditySeconds: max, clockSkewSeconds: skew } = SIGNATURE_LIMITS;
  if (expires <= created) throw new SignatureError("malformed", "The signature's expires must be later than its created.");
  if (expires - created > max)
    throw new SignatureError("validity_too_long", `The signature is valid for ${expires - created} seconds; at most ${max} are accepted.`);
  const now = (options.now?.() ?? new Date()).getTime() / 1000;
  if (created > now + skew)
    throw new SignatureError(
      "not_yet_valid",
      "The signature was created in the future. Check the sending server's clock, then sign again.",
    );
  if (now > expires + skew) throw new SignatureError("expired", "The signature has expired. Sign the request again and send it at once.");

  const sent = new URL(request.url);
  const site = siteDomain(options.site);
  if (!site) throw new SignatureError("wrong_address", "This site has no public https address yet, so it takes no signed requests.");
  if (digest !== (await contentDigest(request.body)))
    throw new SignatureError("body_changed", "Content-Digest does not match the body. Send the exact bytes that were signed, as sha-256.");

  const signed = signatureBase(
    // This site's own address with the path that was asked for: whatever host the request came in on.
    { method: request.method, uri: `https://${site}${sent.pathname}${sent.search}`, digest, agent },
    input.slice(LABEL.length + 1),
  );
  return {
    claimedPeer,
    keyId: m[4] as string,
    created,
    expires,
    nonce: m[3] as string,
    signature,
    signed,
    requestHash: await sha256Hex(signed),
  };
}

/** Whether the signature was made with this public key (32 bytes in base64url). */
export async function signatureMatches(read: ReadSignature, x: string): Promise<boolean> {
  try {
    const raw = fromB64(`${x.replace(/-/g, "+").replace(/_/g, "/")}=`);
    if (!raw) return false;
    const key = await subtle().importKey("raw", plain(raw), { name: "Ed25519" }, false, ["verify"]);
    return await subtle().verify({ name: "Ed25519" }, key, plain(read.signature), plain(read.signed));
  } catch {
    return false;
  }
}
