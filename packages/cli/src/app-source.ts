/**
 * An app's folder as the .tar.gz that `enid deploy` sends: the files Git would keep, so what is in
 * .gitignore stays on this computer. Never node_modules, .next, or a .env file, and a file that
 * looks like it holds a key stops the deploy: a build is given no secrets, and its log can be read.
 */
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

export class SourceError extends Error {}

const MB = 1024 * 1024;
/** What the hosting service takes. Its own check is the one that counts: these answer before an upload. */
export const SOURCE_LIMITS = { files: 20_000, bytes: 250 * MB, packed: 50 * MB } as const;
const ENV_FILE = /^\.env(rc)?($|\.)/;
const ENV_EXAMPLE = /\.(example|sample)$/;
const KEY_FILE = /^id_(rsa|dsa|ecdsa|ed25519)$|\.(p12|pfx|jks|keystore)$/i;
const KEY_TEXT: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\n)*[A-Za-z0-9+/=]{40}/,
  /\bsk-ant-[A-Za-z0-9_-]{30,}/,
  /\b[sr]k_live_[A-Za-z0-9]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{50,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{20,}/,
  /_authToken\s*=\s*(?!\$\{)[^\s$]{8,}/,
];
/** Larger files are media, not settings. */
const KEY_TEXT_MAX = 2 * MB;

const left = (path: string): boolean => {
  const parts = path.split("/");
  const name = parts.at(-1) ?? "";
  return (
    parts.includes("node_modules") || parts.includes(".git") || parts[0] === ".next" || (ENV_FILE.test(name) && !ENV_EXAMPLE.test(name))
  );
};

const run = promisify(execFile);
async function git(cwd: string, args: string[]): Promise<string> {
  // Settings of a Git command this one was started from (a hook) would point it at another folder.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const { stdout } = await run("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env, maxBuffer: 64 * MB });
  return stdout;
}
const LIST = ["ls-files", "-z", "--others", "--exclude-standard"];
const names = (out: string) => [...new Set(out.split("\0"))].filter((p) => p && !left(p));

/** The project's files, as Git sees them, whether or not the folder is in a repository. */
export async function sourceFiles(cwd: string): Promise<string[]> {
  try {
    await git(cwd, ["--version"]);
  } catch {
    throw new SourceError("enid deploy needs Git, to leave out what your .gitignore names. Install Git, then run it again.");
  }
  const tracked: string[] = await git(cwd, [...LIST, "--cached"])
    .then(names)
    .catch(() => []);
  if (tracked.includes("package.json")) return tracked.sort();
  // Not a repository, or one that ignores this folder: the same rules, through an empty one elsewhere.
  const temp = await mkdtemp(join(tmpdir(), "enid-deploy-"));
  try {
    await git(cwd, ["init", "--quiet", "--bare", temp]);
    return names(await git(cwd, ["--git-dir", temp, "--work-tree", cwd, ...LIST])).sort();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const padding = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);
function header(name: Buffer, size: number, mode: number, type: "0" | "x"): Buffer {
  const h = Buffer.alloc(512);
  name.copy(h, 0, 0, 100);
  const octal = (n: number, at: number, length: number) => h.write(n.toString(8).padStart(length - 1, "0"), at, "latin1");
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  h.write("        ", 148, "latin1");
  h.write(type, 156, "latin1");
  h.write("ustar\0" + "00", 257, "latin1");
  octal(
    h.reduce((a, b) => a + b, 0),
    148,
    7,
  );
  return h;
}
/** A path longer than the header holds goes in a pax record before it: "<length> path=<path>\n", which counts its own length. */
function longPath(path: string): Buffer[] {
  const rest = ` path=${path}\n`;
  let length = Buffer.byteLength(rest);
  while (length !== Buffer.byteLength(rest) + String(length).length) length = Buffer.byteLength(rest) + String(length).length;
  const record = Buffer.from(`${length}${rest}`);
  return [header(Buffer.from("path"), record.length, 0o644, "x"), record, padding(record.length)];
}

export interface PackedApp {
  data: Buffer;
  files: number;
}

/** Packs the project. The same files always make the same bytes. */
export async function packApp(cwd: string): Promise<PackedApp> {
  const files = await sourceFiles(cwd);
  if (!files.includes("package.json"))
    throw new SourceError(
      `There is no package.json in ${cwd}. Run enid deploy in your app's own folder, and check that .gitignore does not name it.`,
    );
  if (files.length > SOURCE_LIMITS.files)
    throw new SourceError(
      `The app has ${files.length} files; at most ${SOURCE_LIMITS.files} are taken. Add what the build does not need to .gitignore.`,
    );
  const parts: Buffer[] = [];
  const keys: string[] = [];
  let bytes = 0;
  let count = 0;
  for (const path of files) {
    const at = join(cwd, path);
    const s = await lstat(at).catch(() => null);
    // Deleted here, and not yet in Git.
    if (!s) continue;
    if (s.isSymbolicLink()) throw new SourceError(`${path} is a symbolic link. Replace it with the file itself, or add it to .gitignore.`);
    if (!s.isFile())
      throw new SourceError(`${path} is another Git repository, or not a plain file. Copy its files in, or add it to .gitignore.`);
    bytes += s.size;
    if (bytes > SOURCE_LIMITS.bytes)
      throw new SourceError(
        `The app is larger than ${SOURCE_LIMITS.bytes / MB} MB. Add large media, and what the build does not need, to .gitignore.`,
      );
    const data = await readFile(at);
    if (
      KEY_FILE.test(path.split("/").at(-1) ?? "") ||
      (data.length <= KEY_TEXT_MAX && KEY_TEXT.some((r) => r.test(data.toString("latin1"))))
    )
      keys.push(path);
    const name = Buffer.from(path);
    if (name.length > 100) parts.push(...longPath(path));
    parts.push(header(name, data.length, s.mode & 0o111 ? 0o755 : 0o644, "0"), data, padding(data.length));
    count++;
  }
  if (keys.length)
    throw new SourceError(
      `Nothing was sent: ${keys.length === 1 ? "this file looks" : "these files look"} like ${keys.length === 1 ? "it holds" : "they hold"} a secret key:\n${keys
        .slice(0, 10)
        .map((k) => `  ${k}`)
        .join(
          "\n",
        )}${keys.length > 10 ? `\n  and ${keys.length - 10} more` : ""}\nAdd ${keys.length === 1 ? "it" : "them"} to .gitignore, or take the key out. If it was ever shared or committed, make a new one.`,
    );
  parts.push(Buffer.alloc(1024));
  const data = await promisify(gzip)(Buffer.concat(parts), { level: 9 });
  if (data.length > SOURCE_LIMITS.packed)
    throw new SourceError(
      `The app is ${Math.ceil(data.length / MB)} MB packed; at most ${SOURCE_LIMITS.packed / MB} MB is taken. Add large media to .gitignore.`,
    );
  return { data, files: count };
}
