/**
 * Keys and field-level encryption (BUILD_PLAN M3-3; threat T-15).
 *
 * Personal fields and form drafts are sealed with AES-256-GCM through WebCrypto: a random 96-bit
 * nonce per value, stored as base64(nonce || ciphertext and tag) with the id of the key that
 * sealed it. Additional authenticated data binds each value to where it belongs (a record's
 * project, collection, and idempotency key; a draft's project and id), so a ciphertext copied
 * onto another record or draft does not open.
 *
 * A KeyProvider gives the current key and finds older ones by id, so keys rotate: new values use
 * the current key, old ones still open. The secret broker (M3-9) will provide keys; until then
 * the host builds them with staticKeys, from ENID_RECORDS_KEY. A key id is derived from a hash
 * of the key, never the key itself, and no function here logs or returns key material.
 */
import type { DraftStore, FormDraft, Id, Sealed } from "@enidjs/core";

/** A WebCrypto key (named here: some hosts' type libraries declare CryptoKey as a value only). */
export type AesKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

export interface KeyProvider {
  /** The key new values are sealed with. */
  current(): Promise<{ id: string; key: AesKey }>;
  /** A key by id, current or retired; null if this provider does not have it. */
  byId(id: string): Promise<AesKey | null>;
}

export class KeyError extends Error {
  override name = "KeyError";
}

const subtle = () => globalThis.crypto.subtle;
const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromB64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const encode = (s: string) => new TextEncoder().encode(s);

/**
 * The bytes of a key written in base64, as `openssl rand -base64 32` prints one, with or without its
 * trailing "=" and with any line breaks a copy put in. Empty when it is not base64. Everything that
 * reads ENID_RECORDS_KEY or ENID_RECORDS_OLD_KEYS decodes them here, so a value means the same key
 * to all of it. @internal
 */
export function decodeKey(text: string): Uint8Array<ArrayBuffer> {
  try {
    return fromB64(text.trim());
  } catch {
    return new Uint8Array(0);
  }
}

async function importKey(raw: Uint8Array): Promise<{ id: string; key: AesKey }> {
  const bytes = new Uint8Array(raw); // a copy over a plain ArrayBuffer, as WebCrypto's types want
  const id = `k_${hex(new Uint8Array(await subtle().digest("SHA-256", bytes))).slice(0, 16)}`;
  const key = await subtle().importKey("raw", bytes, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  return { id, key };
}

/**
 * Keys from base64 secrets of 32 random bytes each (`openssl rand -base64 32`). The first seals
 * new values; the rest only open old ones.
 */
export async function staticKeys(secrets: readonly string[]): Promise<KeyProvider> {
  if (secrets.length === 0)
    throw new KeyError("No records key. Set ENID_RECORDS_KEY to 32 random bytes in base64 (openssl rand -base64 32).");
  const keys: { id: string; key: AesKey }[] = [];
  for (const [i, secret] of secrets.entries()) {
    const bytes = decodeKey(secret);
    if (bytes.length !== 32)
      throw new KeyError(
        `${i === 0 ? "ENID_RECORDS_KEY" : `Old records key ${i}`} must be 32 random bytes in base64 (openssl rand -base64 32); it is ${bytes.length} bytes.`,
      );
    const k = await importKey(bytes);
    if (!keys.some((x) => x.id === k.id)) keys.push(k);
  }
  const current = keys[0] as { id: string; key: AesKey };
  return { current: async () => current, byId: async (id) => keys.find((k) => k.id === id)?.key ?? null };
}

/** A random key that lives only in this process: for development, where records live in memory too. */
export async function ephemeralKeys(): Promise<KeyProvider> {
  return staticKeys([toB64(globalThis.crypto.getRandomValues(new Uint8Array(32)))]);
}

/** Seals plaintext for one place (context); it opens only with the same key id and context. */
export async function seal(keys: KeyProvider, plaintext: string, context: string): Promise<Sealed> {
  const { id, key } = await keys.current();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: encode(context) }, key, encode(plaintext)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return { ciphertext: toB64(out), keyId: id };
}

/** Opens a sealed value for the same context. Throws KeyError if the key is gone or the value was altered or moved. */
export async function open(keys: KeyProvider, sealed: Sealed, context: string): Promise<string> {
  const key = await keys.byId(sealed.keyId);
  if (!key)
    throw new KeyError(
      `No key ${sealed.keyId} to open this value. Keep retired keys in ENID_RECORDS_OLD_KEYS until nothing sealed with them is left.`,
    );
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromB64(sealed.ciphertext);
  } catch {
    throw new KeyError("This sealed value is not valid base64.");
  }
  if (bytes.length < 12 + 16) throw new KeyError("This sealed value is too short to be one.");
  try {
    const pt = await subtle().decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: encode(context) },
      key,
      bytes.subarray(12),
    );
    return new TextDecoder().decode(pt);
  } catch {
    throw new KeyError("This sealed value does not open with its key and place: it was altered, or moved from another record.");
  }
}

/** Where a record's personal fields belong. */
export const recordContext = (projectId: Id, collection: string, idempotencyKey: string) =>
  `enid.record\n${projectId}\n${collection}\n${idempotencyKey}`;
/** Where a draft's answers belong. */
export const draftContext = (projectId: Id, draftId: string) => `enid.draft\n${projectId}\n${draftId}`;

/** A draft store whose answers are sealed at rest; the inner store never sees them in the clear. */
export function sealedDrafts(inner: DraftStore, keys: KeyProvider): DraftStore {
  return {
    async getDraft(projectId, id) {
      const d = await inner.getDraft(projectId, id);
      if (!d?.sealed) return d;
      try {
        const answers = JSON.parse(await open(keys, d.sealed, draftContext(projectId, d.id))) as FormDraft["answers"];
        const opened: FormDraft = { ...d, answers };
        delete opened.sealed;
        return opened;
      } catch {
        return null; // a draft that does not open is as good as gone: the visitor starts again
      }
    },
    async putDraft(draft) {
      const sealed = await seal(keys, JSON.stringify(draft.answers), draftContext(draft.projectId, draft.id));
      await inner.putDraft({ ...draft, answers: {}, sealed });
    },
    deleteDraft: (projectId, id) => inner.deleteDraft(projectId, id),
  };
}
