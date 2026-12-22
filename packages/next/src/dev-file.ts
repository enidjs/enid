/**
 * The dev store's snapshot file, shared by every process of one app (next dev runs the app in
 * more than one process, each with its own copy of the dev store).
 *
 * - save writes a temporary file and renames it over the snapshot, so a reader never sees half.
 * - stamp is the file's inode, mtime, and size: each save is a new file, so any change shows.
 * - exclusive holds `<file>.lock` while one operation reloads, runs, and saves, so no process
 *   overwrites another's change. The lock names its owner (a process, on a machine) and appears
 *   with that already in it (a hard link), so it is never empty, whenever its owner stops.
 * - A lock whose owner is gone from this machine is taken over at once: next dev loads the app in
 *   short-lived workers and stops them at any moment. A pid proves nothing when another process has
 *   it now, or when the lock comes from another machine or container. So an owner also renews its
 *   lock while it holds it, and a lock nobody renewed for 10 seconds is taken over too.
 * - An owner that was stopped that long (a laptop asleep, a debugger) and lost its lock is refused
 *   when it saves, rather than overwriting what the others saved since. It checks its lock and
 *   renames in two system calls with nothing between them; the file system has no way to make them
 *   one, so an owner stopped for 10 seconds exactly between the two is the one case not caught.
 * - Calls to exclusive on one snapshotFile run one at a time, so each checks its own lock.
 *
 * Development only: the dev store refuses production.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { link, mkdir, readFile, readlink, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { memoryIdentityStore, type MemoryIdentityState, type MemoryIdentityStore } from "@enidjs/auth";
import type { IdentityStore } from "@enidjs/identity";
import type { DevStorePersistence } from "@enidjs/server";

const STALE_MS = 10_000;
const WAIT_MS = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const code = (e: unknown) => (e as { code?: string }).code;
const orNull = (e: unknown) => (code(e) === "ENOENT" ? null : Promise.reject(e));

let here: Promise<string> | undefined;
/** Where a pid means the same process: this machine and, on Linux, this container's process ids. */
const thisHost = () =>
  (here ??= readlink("/proc/self/ns/pid").then(
    (ns) => `${hostname()} ${ns}`,
    () => hostname(),
  ));

const readLock = (path: string): Promise<string | null> => readFile(path, "utf8").catch(orNull);

/** Whether the lock has this text now. Synchronous, so a caller can act on the answer before anything else here runs. */
function lockIs(path: string, text: string): boolean {
  try {
    return readFileSync(path, "utf8") === text;
  } catch (e) {
    if (code(e) === "ENOENT") return false;
    throw e;
  }
}

/** Creates the lock with its text in it, or answers false when there is one. */
async function takeLock(path: string, text: string): Promise<boolean> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text);
    await link(tmp, path).catch((e: unknown) =>
      // A file system without hard links: created, then written.
      code(e) === "EEXIST" ? Promise.reject(e) : writeFile(path, text, { flag: "wx" }),
    );
    return true;
  } catch (e) {
    if (code(e) === "EEXIST") return false;
    throw e;
  } finally {
    await rm(tmp, { force: true });
  }
}

/** The owner a lock names, or null for one this version did not write: then only its age counts. */
function ownerOf(text: string): { pid?: unknown; host?: unknown } | null {
  try {
    return JSON.parse(text) as { pid?: unknown; host?: unknown } | null;
  } catch {
    return null;
  }
}

/** Whether a lock's owner has left it: gone from this machine, or not renewing it. */
async function abandoned(path: string, text: string, staleMs: number): Promise<boolean> {
  const owner = ownerOf(text);
  if (typeof owner?.pid === "number" && owner.pid > 0 && owner.host === (await thisHost())) {
    try {
      process.kill(owner.pid, 0); // sends nothing: it asks whether the process exists
    } catch (e) {
      if (code(e) === "ESRCH") return true;
    }
  }
  const held = await stat(path).catch(orNull);
  return held !== null && Date.now() - held.mtimeMs > staleMs;
}

/**
 * Removes an abandoned lock. Only the holder of a second lock, named for the first one's text, may:
 * without it, two processes that both saw the abandoned lock could each remove what is there, and
 * the later one would remove the lock the other had just taken.
 */
async function clearLock(path: string, text: string, mine: string, staleMs: number): Promise<void> {
  const by = `${path}.${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
  if (!(await takeLock(by, mine))) {
    const other = await readLock(by);
    if (other !== null && (await abandoned(by, other, staleMs))) await clearLock(by, other, mine, staleMs);
    return;
  }
  try {
    if ((await abandoned(path, text, staleMs)) && lockIs(path, text)) rmSync(path, { force: true });
  } finally {
    if (lockIs(by, mine)) rmSync(by, { force: true });
  }
}

export function snapshotFile(file: string, { staleMs = STALE_MS }: { staleMs?: number } = {}): Required<DevStorePersistence> {
  const lock = `${file}.lock`;
  /** The text of the lock this holds now, or null. */
  let held: string | null = null;
  /** Settles when the calls to exclusive so far are over. */
  let queue: Promise<unknown> = Promise.resolve();
  return {
    load: () => readFile(file, "utf8").catch(orNull),
    async save(text) {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, text);
      if (held !== null && !lockIs(lock, held)) {
        rmSync(tmp, { force: true });
        throw new Error(
          `This change was not saved to ${file}: this process did not answer for ${staleMs / 1000} s (asleep, or stopped in a debugger), and its lock was taken over. Try again.`,
        );
      }
      renameSync(tmp, file);
    },
    async stamp() {
      const s = await stat(file).catch(orNull);
      // The lock was lost: this may be another process's save, so it must not pass for the one read or saved here.
      if (held !== null && !lockIs(lock, held)) return `not ours ${randomUUID()}`;
      return s ? `${s.ino}:${s.mtimeMs}:${s.size}` : null;
    },
    exclusive<T>(fn: () => Promise<T>): Promise<T> {
      const deadline = Date.now() + WAIT_MS; // from the call, so queued calls do not wait 20 s each in turn
      const call = queue.then(() => locked(fn, deadline));
      queue = call.catch(() => undefined);
      return call;
    },
  };

  async function locked<T>(fn: () => Promise<T>, deadline: number): Promise<T> {
    const mine = JSON.stringify({ id: randomUUID(), pid: process.pid, host: await thisHost() });
    await mkdir(dirname(lock), { recursive: true });
    for (;;) {
      const other = await readLock(lock);
      if (other === null) {
        if (await takeLock(lock, mine)) break;
      } else if (await abandoned(lock, other, staleMs)) {
        await clearLock(lock, other, mine, staleMs);
      }
      if (Date.now() > deadline)
        throw new Error(
          `The dev store ${file} has been locked for ${WAIT_MS / 1000} s by another process (${other ?? "several in turn"}). If that process is stuck, stop it and try again.`,
        );
      await sleep(5 + Math.random() * 15);
    }
    held = mine;
    const renewing = setInterval(() => {
      const now = new Date();
      utimes(lock, now, now).catch(() => undefined);
    }, staleMs / 5);
    renewing.unref();
    try {
      return await fn();
    } finally {
      clearInterval(renewing);
      held = null;
      if (lockIs(lock, mine)) rmSync(lock, { force: true });
    }
  }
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
      const store = mem;
      const fn = (store as unknown as Record<PropertyKey, unknown>)[prop];
      if (typeof fn !== "function") throw new Error(`Enid Auth's store has no ${String(prop)}.`);
      const before = JSON.stringify(store.state());
      const out: unknown = await (fn as (...a: unknown[]) => unknown).apply(store, args);
      const after = JSON.stringify(store.state());
      if (after !== before) {
        mem = undefined; // if the save fails, the next call reads the file again
        await disk.save(after);
        mem = store;
        seen = await disk.stamp();
      }
      return out;
    });
  return new Proxy({} as IdentityStore, {
    get: (_t, prop) => (prop === "then" ? undefined : (...args: unknown[]) => call(prop, args)),
  });
}
