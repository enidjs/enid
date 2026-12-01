/**
 * A software passkey for end-to-end tests over HTTP (ES256, no dependencies): it enrolls with an
 * Enid Auth enrollment link and signs in, as a browser and a platform authenticator would, keeping
 * the site's cookies and sending its Origin and per-session token. Tests only.
 */
import { Buffer } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";

const { subtle } = webcrypto;
const { fetch } = globalThis;
const b64 = (b) => Buffer.from(b).toString("base64url");
const unb64 = (s) => new Uint8Array(Buffer.from(s, "base64url"));
const sha = (b) => new Uint8Array(createHash("sha256").update(b).digest());

function head(major, n) {
  if (n < 24) return [(major << 5) | n];
  if (n < 0x100) return [(major << 5) | 24, n];
  return [(major << 5) | 25, n >> 8, n & 0xff];
}
/** CBOR for the few shapes a passkey needs: small ints, bytes, text, and maps. */
function cbor(v) {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") {
    const b = Buffer.from(v, "utf8");
    return [...head(3, b.length), ...b];
  }
  if (v instanceof Uint8Array) return [...head(2, v.length), ...v];
  if (v instanceof Map) return [...head(5, v.size), ...[...v].flatMap(([k, x]) => [...cbor(k), ...cbor(x)])];
  throw new Error("unsupported");
}
function der(raw) {
  const int = (x) => {
    let i = 0;
    while (i < x.length - 1 && x[i] === 0) i++;
    let v = [...x.slice(i)];
    if (v[0] & 0x80) v = [0, ...v];
    return [0x02, v.length, ...v];
  };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

/** A browser for one site: cookies kept, Origin and the per-session token sent. */
export function browser(base) {
  const jar = new Map([["__Host-enid-csrf", "e".repeat(43)]]);
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const keep = (r) => {
    for (const c of r.headers.getSetCookie()) {
      const pair = c.split(";")[0];
      const i = pair.indexOf("=");
      if (/Max-Age=0\b/.test(c)) jar.delete(pair.slice(0, i));
      else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return r;
  };
  return {
    jar,
    get: async (path) => keep(await fetch(base + path, { headers: { cookie: cookie() }, redirect: "manual" })),
    post: async (path, body = {}) =>
      keep(
        await fetch(base + path, {
          method: "POST",
          redirect: "manual",
          headers: {
            origin: new URL(base).origin,
            "sec-fetch-site": "same-origin",
            cookie: cookie(),
            "x-enid-csrf": jar.get("__Host-enid-csrf"),
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      ),
  };
}

/** Makes a passkey from an enrollment link; returns it, with the recovery codes the site showed. */
export async function enroll(b, link) {
  const token = link.split("#t=")[1];
  const options = await b.post("/_enid/auth/enroll/options", { token });
  if (options.status !== 200) throw new Error(`enroll/options: ${options.status} ${await options.text()}`);
  const { publicKey } = await options.json();
  const origin = new URL(link).origin;
  const keys = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = new Uint8Array(await subtle.exportKey("raw", keys.publicKey));
  const credentialId = webcrypto.getRandomValues(new Uint8Array(32));
  const cose = new Uint8Array(
    cbor(
      new Map([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, raw.slice(1, 33)],
        [-3, raw.slice(33)],
      ]),
    ),
  );
  const authData = new Uint8Array([...sha(publicKey.rp.id), 0x45, 0, 0, 0, 0, ...new Uint8Array(16), 0, 32, ...credentialId, ...cose]);
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: publicKey.challenge, origin, crossOrigin: false }));
  const attestationObject = new Uint8Array(
    cbor(
      new Map([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    ),
  );
  const id = b64(credentialId);
  const done = await b.post("/_enid/auth/enroll/verify", {
    token,
    credential: {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64(clientData), attestationObject: b64(attestationObject) },
    },
  });
  if (done.status !== 201) throw new Error(`enroll/verify: ${done.status} ${await done.text()}`);
  const { recoveryCodes } = await done.json();
  return { passkey: { keys, credentialId, userHandle: publicKey.user.id, rpId: publicKey.rp.id, origin, counter: 0 }, recoveryCodes };
}

/** Signs in with a passkey made by enroll(). */
export async function signIn(b, passkey) {
  const options = await b.post("/_enid/auth/passkey/sign-in/options");
  const { publicKey } = await options.json();
  passkey.counter += 1;
  const authData = new Uint8Array([...sha(passkey.rpId), 0x05, 0, 0, 0, passkey.counter]);
  const clientData = Buffer.from(
    JSON.stringify({ type: "webauthn.get", challenge: publicKey.challenge, origin: passkey.origin, crossOrigin: false }),
  );
  const signed = new Uint8Array([...authData, ...sha(clientData)]);
  const signature = der(new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, passkey.keys.privateKey, signed)));
  const id = b64(passkey.credentialId);
  return b.post("/_enid/auth/passkey/sign-in/verify", {
    credential: {
      id,
      rawId: id,
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(signature),
        userHandle: passkey.userHandle,
      },
    },
  });
}
export { unb64 };
