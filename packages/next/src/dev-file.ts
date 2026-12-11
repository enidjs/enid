/**
 * The dev store's snapshot file, shared by every process of one app (next dev runs the app in
 * more than one process, each with its own copy of the dev store).
 *
 * - save writes a temporary file and renames it over the snapshot, so a reader never sees half.
 * - stamp is the file's inode, mtime, and size: each save is a new file, so any change shows.
 * - exclusive holds `<file>.lock` (created with O_EXCL) while one operation reloads, runs, and
 *   saves, so no process overwrites another's change. A lock older than 10 seconds is left by a
 *   process that stopped, and is taken over.
 *
 * Development only: the dev store refuses production.
 */
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { memoryIdentityStore, type MemoryIdentityState, type MemoryIdentityStore } from "@enidjs/auth";
import type { IdentityStore } from "@enidjs/identity";
import type { DevStorePersistence } from "@enidjs/server";

const STALE_MS = 10_000;
const WAIT_MS = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const code = (e: unknown) => (e as { code?: string }).code;

export function snapshotFile(file: string): Required<DevStorePersistence> {
  const lock = `${file}.lock`;
  return {
    load: () => readFile(file, "utf8").catch((e: unknown) => (code(e) === "ENOENT" ? null : Promise.reject(e))),
    async save(text) {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
    async stamp() {
      const s = await stat(file).catch((e: unknown) => (code(e) === "ENOENT" ? null : Promise.reject(e)));
      return s ? `${s.ino}:${s.mtimeMs}:${s.size}` : null;
    },
    async exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const deadline = Date.now() + WAIT_MS;
      for (;;) {
        try {
          const handle = await open(lock, "wx");
          await handle.writeFile(String(process.pid));
          await handle.close();
          break;
        } catch (e) {
          if (code(e) === "ENOENT") {
            await mkdir(dirname(lock), { recursive: true });
            continue;
          }
          if (code(e) !== "EEXIST") throw e;
          const held = await stat(lock).catch(() => null);
          if (held && Date.now() - held.mtimeMs > STALE_MS) {
            await rm(lock, { force: true });
            continue;
          }
          if (Date.now() > deadline)
            throw new Error(
              `The dev store ${file} has been locked for ${WAIT_MS / 1000} s by another process. If no next dev is running, delete ${lock}.`,
              {
                cause: e,
              },
            );
          await sleep(5 + Math.random() * 15);
        }
      }
      try {
        return await fn();
      } finally {
        await rm(lock, { force: true });
      }
    },
  };
}

const STATE_KEYS = ["accounts", "passkeys", "sessions", "emailTokens", "recoveryCodes", "challenges"] as const;

/** A dev identity file, checked before use: an object of the six lists, each row an object with a string id. */
function readIdentityState(text: string, file: string): MemoryIdentityState {
  const refuse = (why: string) =>
    new Error(
      `The dev identity file ${file} is not valid (${why}). Stop enid dev, delete the file, and sign up again: it holds development accounts only.`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refuse("not JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw refuse("not an object");
  const o = parsed as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !(STATE_KEYS as readonly string[]).includes(k));
  if (extra.length) throw refuse(`unknown key ${extra[0]}`);
  for (const k of STATE_KEYS) {
    const rows = o[k];
    if (!Array.isArray(rows)) throw refuse(`${k} is not a list`);
    if (rows.some((r) => !r || typeof r !== "object" || typeof (r as { id?: unknown }).id !== "string"))
      throw refuse(`a row of ${k} has no id`);
  }
  return o as unknown as MemoryIdentityState;
}

/**
 * Enid Auth's records in development (Track A3), kept in a file beside the dev store's snapshot,
 * so every process of next dev sees the same visitors and their sessions, and they survive a restart.
 *
 * Each call holds the file's lock, reloads the file if another process changed it, runs on an
 * in-memory store, and saves only when the call changed something. The file holds the accounts
 * (with their email addresses), passkeys' public keys, and only hashes of session, link, and
 * recovery secrets, as the PostgreSQL store does. Development only: createEnidApp uses it only
 * when development with visitors is on, which production never is.
 */
export function devIdentityFile(file: string): IdentityStore {
  const disk = snapshotFile(file);
  let mem: MemoryIdentityStore | undefined;
  let seen: string | null = null;
  const call = (prop: PropertyKey, args: unknown[]) =>
    disk.exclusive(async () => {
      const now = await disk.stamp();
      if (!mem || now !== seen) {
        const text = await disk.load();
        mem = memoryIdentityStore(text ? { state: readIdentityState(text, file) } : {});
        seen = now;
      }
      const store = mem as unknown as Record<PropertyKey, unknown>;
      const fn = store[prop];
      if (typeof fn !== "function") throw new Error(`Enid Auth's store has no ${String(prop)}.`);
      const before = JSON.stringify(mem.state());
      const out: unknown = await (fn as (...a: unknown[]) => unknown).apply(mem, args);
      const after = JSON.stringify(mem.state());
      if (after !== before) {
        await disk.save(after);
        seen = await disk.stamp();
      }
      return out;
    });
  return new Proxy({} as IdentityStore, {
    get: (_t, prop) => (prop === "then" ? undefined : (...args: unknown[]) => call(prop, args)),
  });
}
