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
import type { DevStorePersistence } from "@enidjs/server";

const STALE_MS = 10_000;
const WAIT_MS = 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const code = (e: unknown) => (e as { code?: string }).code;

export function snapshotFile(file: string): DevStorePersistence {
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
