/**
 * Reading and writing tar files (security-critical: an owner's source and a finished build arrive
 * as tar, made by code we do not trust).
 *
 * readTar gives only plain files, folders, and symbolic links, whose paths are relative and hold no
 * "..", each once and nothing under a link. Anything else (a device, a hard link, a file that would
 * delete another when an image is unpacked) is refused with the path named. Files are streamed, so
 * a large one is never held in memory, and the total is counted as it is read, so a small archive
 * that unpacks to a huge one is stopped; headers count too.
 */
import { posix } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { HostingError } from "./schemas";

export interface TarEntry {
  path: string;
  type: "file" | "folder" | "link";
  /** Whether anyone may run it. Every other permission is dropped. */
  executable: boolean;
  size: number;
  /** Where a link points, as written. */
  target?: string;
  /** The file's bytes. Read them before asking for the next entry; what is left is skipped. */
  data: AsyncIterable<Buffer>;
}
export interface TarLimits {
  /** What the archive is, for errors: "The build's output". */
  what: string;
  files: number;
  bytes: number;
}

const BLOCK = 512;
/** Headers that may come before one entry. Real archives have one or two. */
const MAX_HEADERS = 4;
const MAX_DEPTH = 64;

/** The stream unpacked. An error in it reaches the reader, and a reader that stops early closes it. */
export function gunzipped(source: Readable): Readable {
  const out = createGunzip();
  pipeline(source, out).catch(() => undefined); // The reader is given the same error by out.
  return out;
}
const refused = (l: TarLimits, why: string) => new HostingError("invalid_input", `${l.what} was refused: ${why}`);

/** Takes exact numbers of bytes from a stream of chunks. */
function reader(source: AsyncIterable<Uint8Array>) {
  const it = source[Symbol.asyncIterator]();
  let held: Buffer = Buffer.alloc(0);
  const some = async (max: number): Promise<Buffer | null> => {
    while (!held.length) {
      const next = await it.next();
      if (next.done) return null;
      held = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
    }
    const out = held.subarray(0, max);
    held = held.subarray(out.length);
    return out;
  };
  const exactly = async (n: number): Promise<Buffer | null> => {
    const parts: Buffer[] = [];
    for (let left = n; left > 0;) {
      const part = await some(left);
      if (!part) return null;
      parts.push(part);
      left -= part.length;
    }
    return Buffer.concat(parts);
  };
  return { some, exactly, end: async () => void (await it.return?.()) };
}

const text = (b: Buffer): string => {
  const end = b.indexOf(0);
  return b.subarray(0, end < 0 ? b.length : end).toString("utf8");
};
function octal(b: Buffer, l: TarLimits): number {
  const s = text(b).trim();
  if (!/^[0-7]{0,12}$/.test(s)) throw refused(l, "it is not a tar file this reader knows. Make it with tar's posix format.");
  return s ? parseInt(s, 8) : 0;
}
interface Extended {
  path?: string;
  linkpath?: string;
  size?: string;
}
/** The records of a pax header that matter here: "<length> <key>=<value>\n". */
function pax(b: Buffer, l: TarLimits): Extended {
  const out: Extended = {};
  for (let at = 0; at < b.length;) {
    const space = b.indexOf(32, at);
    const length = space < 0 ? NaN : Number(b.subarray(at, space).toString("latin1"));
    if (!Number.isInteger(length) || length < 5 || at + length > b.length) throw refused(l, "one of its headers is damaged.");
    const record = b.subarray(space + 1, at + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    const key = record.slice(0, eq);
    if (key === "path" || key === "linkpath" || key === "size") out[key] = record.slice(eq + 1);
    at += length;
  }
  return out;
}

/** The path as a relative one with no "." or "..", or a refusal. "" is the archive's own folder. */
function cleanPath(raw: string, l: TarLimits): string {
  const shown = JSON.stringify(raw.slice(0, 200));
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\\ufffd]/.test(raw) || Buffer.byteLength(raw) > 1024)
    throw refused(l, `the path ${shown} has characters or a length that is not allowed.`);
  if (raw.startsWith("/")) throw refused(l, `the path ${shown} is absolute. Use paths inside the project.`);
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length > MAX_DEPTH) throw refused(l, `the path ${shown} is more than ${MAX_DEPTH} folders deep.`);
  if (parts.includes("..")) throw refused(l, `the path ${shown} leaves the project. Use paths inside the project.`);
  // In an image layer, a file named .wh.x deletes x from the layers below.
  if (parts.some((p) => p.startsWith(".wh.")))
    throw refused(l, `the name ${shown} starts with ".wh.", which an image reads as a deletion. Rename it.`);
  return parts.join("/");
}

export async function* readTar(source: AsyncIterable<Uint8Array>, limits: TarLimits): AsyncGenerator<TarEntry> {
  const input = reader(source);
  const damaged = () => refused(limits, "it ends too early or is damaged. Send it again.");
  const seen = new Map<string, TarEntry["type"]>();
  /** Every path something was found under: none of them may be anything but a folder. */
  const parents = new Set<string>();
  let files = 0;
  let bytes = 0;
  let headers = 0;
  let extended: Extended = {};
  const count = (size: number) => {
    bytes += size;
    if (bytes > limits.bytes)
      throw refused(limits, `it is larger than ${Math.round(limits.bytes / 1024 / 1024)} MB unpacked. Remove what the site does not need.`);
  };
  try {
    for (;;) {
      const h = await input.exactly(BLOCK);
      if (!h) throw damaged();
      if (h.every((b) => b === 0)) return;
      const sum = h.reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0);
      if (octal(h.subarray(148, 156), limits) !== sum) throw damaged();
      const kind = String.fromCharCode(h[156] || 48);
      const ustar = h.subarray(257, 262).toString("latin1") === "ustar" && h[262] === 0;
      let size = octal(h.subarray(124, 136), limits);
      if (extended.size !== undefined) {
        size = Number(extended.size);
        if (!Number.isSafeInteger(size) || size < 0) throw damaged();
      }
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;

      // Headers about the next entry: pax (x), pax for all (g: Git writes the commit there), GNU long names (L, K).
      if (kind === "x" || kind === "g" || kind === "L" || kind === "K") {
        if (size > 64 * 1024 || ++headers > MAX_HEADERS) throw damaged();
        count(size);
        const body = await input.exactly(size + padding);
        if (!body) throw damaged();
        const value = body.subarray(0, size);
        if (kind === "x") Object.assign(extended, pax(value, limits));
        if (kind === "L") extended.path = text(value);
        if (kind === "K") extended.linkpath = text(value);
        continue;
      }
      const prefix = ustar ? text(h.subarray(345, 500)) : "";
      const name = extended.path ?? (prefix ? `${prefix}/${text(h.subarray(0, 100))}` : text(h.subarray(0, 100)));
      const target = extended.linkpath ?? text(h.subarray(157, 257));
      extended = {};
      headers = 0;
      const type = ({ "0": "file", "7": "file", "5": "folder", "2": "link" } as const)[kind];
      const path = cleanPath(name, limits);
      if (!type) throw refused(limits, `${JSON.stringify(path)} is not a plain file, a folder, or a symbolic link. Remove it.`);
      if (type !== "file" && size) throw damaged();
      if (path) {
        const before = seen.get(path);
        if (before !== undefined && !(before === "folder" && type === "folder"))
          throw refused(limits, `${JSON.stringify(path)} is there twice.`);
        if (type !== "folder" && parents.has(path))
          throw refused(limits, `${JSON.stringify(path)} has files under it, but is not a folder.`);
        for (let up = posix.dirname(path); up !== "." && !parents.has(up); up = posix.dirname(up)) {
          const parent = seen.get(up);
          if (parent !== undefined && parent !== "folder")
            throw refused(limits, `${JSON.stringify(path)} is under ${JSON.stringify(up)}, which is not a folder.`);
          parents.add(up);
        }
        seen.set(path, type);
      } else if (type !== "folder") throw damaged();
      if (++files > limits.files) throw refused(limits, `it holds more than ${limits.files} files. Remove what the site does not need.`);
      count(size);

      let left = size;
      const data = (async function* () {
        while (left > 0) {
          const part = await input.some(left);
          if (!part) throw damaged();
          left -= part.length;
          yield part;
        }
      })();
      const executable = (octal(h.subarray(100, 108), limits) & 0o111) !== 0;
      if (path) yield { path, type, executable, size, data, ...(type === "link" ? { target } : {}) };
      while (left > 0) {
        const part = await input.some(left);
        if (!part) throw damaged();
        left -= part.length;
      }
      if (padding && !(await input.exactly(padding))) throw damaged();
    }
  } finally {
    await input.end();
  }
}

/**
 * The first link that leads out of the archive, or nowhere, followed as a computer would: through
 * the other links in it. `links` is every link's path and where it points.
 */
export function linkOutside(links: ReadonlyMap<string, string>): string | undefined {
  for (const [path, target] of links) {
    const at = path.split("/").slice(0, -1);
    const todo = [target];
    for (let steps = 0; todo.length; steps++) {
      const next = todo.pop() ?? "";
      if (steps > 256 || !next || next.length > 1024 || next.startsWith("/") || next.includes("\\")) return path;
      if (next.includes("/")) {
        const parts = next.split("/").filter((p) => p !== "" && p !== ".");
        todo.push(...parts.reverse());
      } else if (next === "..") {
        if (!at.length) return path;
        at.pop();
      } else if (next !== ".") {
        const further = links.get([...at, next].join("/"));
        if (further === undefined) at.push(next);
        else todo.push(further);
      }
    }
  }
  return undefined;
}

export interface TarWrite {
  path: string;
  type: TarEntry["type"];
  executable?: boolean;
  size?: number;
  target?: string;
  /** The owner, both user and group. Default 0, root. */
  owner?: number;
}

/** One entry's header. Everything not given is fixed (root, 1970), so the same files give the same bytes. */
export function tarHeader(e: TarWrite): Buffer {
  const path = e.type === "folder" ? `${e.path}/` : e.path;
  const target = e.target ?? "";
  const size = e.size ?? 0;
  const block = (name: string, link: string, bytes: number, kind: string, mode: number): Buffer => {
    const h = Buffer.alloc(BLOCK);
    const number = (value: number, at: number, width: number) => h.write(`${value.toString(8).padStart(width - 1, "0")}\0`, at, "latin1");
    h.write(name, 0, 100, "utf8");
    number(mode, 100, 8);
    number(e.owner ?? 0, 108, 8);
    number(e.owner ?? 0, 116, 8);
    number(bytes, 124, 12);
    number(0, 136, 12);
    h.write("        ", 148, "latin1");
    h.write(kind, 156, "latin1");
    h.write(link, 157, 100, "utf8");
    h.write("ustar\0" + "00", 257, "latin1");
    const sum = h.reduce((n, b) => n + b, 0);
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
    return h;
  };

  const long = (s: string) => Buffer.byteLength(s) > 100 || /[^\u0020-\u007e]/.test(s);
  const parts: Buffer[] = [];
  const records: Buffer[] = [];
  for (const [key, value] of [
    ["path", path],
    ["linkpath", target],
  ] as const)
    if (long(value)) {
      const rest = Buffer.byteLength(` ${key}=${value}\n`);
      let length = rest + 1;
      while (rest + String(length).length !== length) length = rest + String(length).length;
      records.push(Buffer.from(`${length} ${key}=${value}\n`));
    }
  if (records.length) {
    const body = Buffer.concat(records);
    parts.push(block("pax", "", body.length, "x", 0o644), body, tarPadding(body.length));
  }
  const short = (s: string) => (long(s) ? "long" : s);
  const mode = e.type === "link" ? 0o777 : e.type === "folder" || e.executable ? 0o755 : 0o644;
  parts.push(block(short(path), short(target), size, { file: "0", folder: "5", link: "2" }[e.type], mode));
  return Buffer.concat(parts);
}
export const tarPadding = (size: number): Buffer => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
export const tarEnd = (): Buffer => Buffer.alloc(BLOCK * 2);
