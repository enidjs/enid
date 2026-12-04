/**
 * A strict, bounded reader for the CBOR that WebAuthn uses (RFC 8949; WebAuthn §6.5, CTAP2's
 * canonical form). Security-critical: it reads bytes an attacker chooses.
 *
 * Read: unsigned and negative integers (to 2^53), byte and text strings, arrays, maps keyed by
 * integers or text, false, true, and null. Refused: indefinite lengths, tags, floats, undefined
 * and other simple values, non-shortest lengths, duplicate map keys, invalid UTF-8, nesting deeper
 * than 8, more than 256 entries in one container or 2048 items in all, and any length longer than
 * what remains of the input (checked before anything is allocated).
 */
import { WebAuthnError } from "./bytes";

export type CborValue = number | string | boolean | null | Uint8Array | CborValue[] | CborMap;
export type CborMap = Map<number | string, CborValue>;

const MAX_DEPTH = 8;
const MAX_ENTRIES = 256;
const MAX_ITEMS = 2048;

const fail = (message: string): never => {
  throw new WebAuthnError("cbor", `Malformed CBOR: ${message}.`);
};

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface Decoded {
  value: CborValue;
  /** Bytes read: the end of the value within the input. */
  length: number;
}

/**
 * Decodes one value from the start of `bytes`. With `{ whole: true }` (the default), bytes after
 * the value are refused; with `{ whole: false }`, the caller gets the value's length to go on.
 */
export function decodeCbor(bytes: Uint8Array, options: { whole?: boolean } = {}): Decoded {
  let at = 0;
  let items = 0;

  const need = (n: number) => {
    if (n > bytes.length - at) fail(`${n} more bytes needed at offset ${at}, ${bytes.length - at} left`);
  };
  const byte = (): number => {
    need(1);
    return bytes[at++] as number;
  };
  const argument = (info: number): number => {
    if (info < 24) return info;
    let n: number;
    let min: number;
    if (info === 24) {
      n = byte();
      min = 24;
    } else if (info === 25) {
      need(2);
      n = ((bytes[at] as number) << 8) | (bytes[at + 1] as number);
      at += 2;
      min = 0x100;
    } else if (info === 26) {
      need(4);
      n =
        (((bytes[at] as number) << 24) >>> 0) +
        (((bytes[at + 1] as number) << 16) | ((bytes[at + 2] as number) << 8) | (bytes[at + 3] as number));
      at += 4;
      min = 0x10000;
    } else if (info === 27) {
      need(8);
      const hi =
        (((bytes[at] as number) << 24) >>> 0) +
        (((bytes[at + 1] as number) << 16) | ((bytes[at + 2] as number) << 8) | (bytes[at + 3] as number));
      const lo =
        (((bytes[at + 4] as number) << 24) >>> 0) +
        (((bytes[at + 5] as number) << 16) | ((bytes[at + 6] as number) << 8) | (bytes[at + 7] as number));
      at += 8;
      if (hi > 0x1fffff) fail("an integer larger than 2^53");
      n = hi * 0x100000000 + lo;
      min = 0x100000000;
    } else {
      return fail(info === 31 ? "an indefinite length" : `reserved additional information ${info}`);
    }
    if (n < min) fail("a length or integer not in its shortest form");
    return n;
  };

  const item = (depth: number): CborValue => {
    if (depth > MAX_DEPTH) fail(`nesting deeper than ${MAX_DEPTH}`);
    if (++items > MAX_ITEMS) fail(`more than ${MAX_ITEMS} items`);
    const head = byte();
    const major = head >> 5;
    const info = head & 0x1f;
    switch (major) {
      case 0:
        return argument(info);
      case 1:
        return -1 - argument(info);
      case 2: {
        const n = argument(info);
        need(n);
        const out = bytes.slice(at, at + n);
        at += n;
        return out;
      }
      case 3: {
        const n = argument(info);
        need(n);
        let s: string;
        try {
          s = utf8.decode(bytes.subarray(at, at + n));
        } catch {
          return fail("a text string that is not UTF-8");
        }
        at += n;
        return s;
      }
      case 4: {
        const n = argument(info);
        if (n > MAX_ENTRIES) fail(`an array of more than ${MAX_ENTRIES} entries`);
        need(n); // each entry takes at least one byte
        const out: CborValue[] = [];
        for (let i = 0; i < n; i++) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const n = argument(info);
        if (n > MAX_ENTRIES) fail(`a map of more than ${MAX_ENTRIES} entries`);
        need(2 * n);
        const out: CborMap = new Map();
        for (let i = 0; i < n; i++) {
          const key = item(depth + 1);
          if (typeof key !== "number" && typeof key !== "string") fail("a map key that is not an integer or text");
          if (out.has(key as number | string)) fail(`a duplicate map key ${JSON.stringify(key)}`);
          out.set(key as number | string, item(depth + 1));
        }
        return out;
      }
      case 6:
        return fail("a tag");
      default:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        return fail(info >= 25 && info <= 27 ? "a floating-point number" : `simple value ${info}`);
    }
  };

  const value = item(1);
  if ((options.whole ?? true) && at !== bytes.length) fail(`${bytes.length - at} bytes after the value`);
  return { value, length: at };
}

export const isMap = (v: CborValue | undefined): v is CborMap => v instanceof Map;
export const isBytes = (v: CborValue | undefined): v is Uint8Array => v instanceof Uint8Array;
