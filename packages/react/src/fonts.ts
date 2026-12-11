/**
 * The bundled fonts' files (core BUNDLED_FONTS), for the site to serve at /_enid/fonts/<file>.
 * Server only: import it as "@enidjs/react/fonts", never from a page. The bytes are embedded in
 * fonts-data.ts, written by `pnpm --filter @enidjs/react fonts` from the woff2 files in fonts/, so
 * they are bundled with the app and need no file system at runtime.
 */
import { FONT_DATA } from "./fonts-data";
import { FONT_VERSIONS } from "./fonts-manifest";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const c of clean) {
    const n = INDEX.get(c);
    if (n === undefined) throw new Error("fonts-data.ts is not base64: run pnpm --filter @enidjs/react fonts");
    value = (value << 6) | n;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >> bits) & 0xff;
    }
  }
  return out;
}

const decoded = new Map<string, Uint8Array>();

/** A bundled font file by name, with the version its URL carries; null for any other name. */
export function bundledFontFile(file: string): { bytes: Uint8Array; version: string } | null {
  if (!Object.hasOwn(FONT_DATA, file) || !Object.hasOwn(FONT_VERSIONS, file)) return null;
  let bytes = decoded.get(file);
  if (!bytes) {
    bytes = decodeBase64(FONT_DATA[file] as string);
    decoded.set(file, bytes);
  }
  return { bytes, version: FONT_VERSIONS[file] as string };
}
