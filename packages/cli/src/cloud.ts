/**
 * `enid login`, `enid logout`, and `enid deploy`: publish a site to Nidlo, or to any other hosting
 * service that runs the owner API (/owner-api), like `vercel deploy` for an Enid app.
 *
 * - login: the service gives a code; the owner types it in their dashboard, signed in there, and approves;
 *   the CLI collects an owner token and keeps it in <config>/enid/cloud.json (mode 0600). The token
 *   is never printed and never a flag. The service's address comes from --cloud, ENID_CLOUD_URL, or
 *   the saved sign-in, in that order, and is Nidlo's (DEFAULT_HOSTING) when none is given. It is
 *   kept with the token.
 * - deploy, a project with its own code (components/, actions/, agents/): the whole app is sent, built
 *   by the service, and goes live once it answers (app-source.ts packs it; deployApp follows it).
 *   Then its graph, if there is one here, is sent as below.
 * - deploy, a project without: on the first run it starts the site through the service's checkout
 *   and waits for it to run. Then it mints a short-lived token on the site, turns the local graph
 *   (the files `enid pull` writes) into one change set, as `enid push` does, and prints the site's
 *   address and a preview link; --prod also publishes it.
 *   Only pages, content, and data are deployed (what the deploy token may write); other node types
 *   (logic, composite components, agents, policy, links) are left as they are on the site, and said.
 *   The change set's base is the version this project last published there, so an edit made on the
 *   site since is a conflict for the site to report, never overwritten.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { diffGraphs, GRAPH_LIMITS, type Graph, type GraphNode } from "@enidjs/core";
import { packApp, SourceError } from "./app-source";
import { readSnapshot, SnapshotError, type SnapshotNode } from "./files";
import { GenerateError, scanConventions } from "./generate";

export interface CloudIo {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  fetch?: typeof fetch;
  /** Opens a link in the browser. Default: the platform's opener; failures are ignored (the link is printed too). */
  open?: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export class CloudExit extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;
/** What a deploy token may write: pages and content (pages.write), and data (data.write). */
const DEPLOYABLE: ReadonlySet<string> = new Set([
  "route",
  "page",
  "redirect",
  "asset",
  "fact",
  "testimonial",
  "theme",
  "collection",
  "form",
  "tool",
]);
const SITE_NAME = /^[a-z](?:[a-z0-9]|-(?!-)){1,22}[a-z0-9]$/;
const OWNER_TOKEN = /^eco_[A-Za-z0-9_-]{43}$/;
const LINK_FILE = join(".enid", "deploy.json");
const WAIT_FOR_SITE_MS = 30 * 60_000;
const REQUEST_MS = 30_000;
/** Node's own limit for receiving a request, which the service keeps. */
const UPLOAD_MS = 5 * 60_000;
const WAIT_FOR_VERSION_MS = 60 * 60_000;
/** A string from the service or the site, printed: no control characters (no terminal escapes), and short. */
const plain = (v: unknown, max = 500) =>
  String(v)
    // eslint-disable-next-line no-control-regex -- matching control characters is the point: they are replaced
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .slice(0, max);

const configFile = (io: CloudIo) => {
  const base = io.env.ENID_CONFIG_DIR ?? join(io.env.XDG_CONFIG_HOME ?? join(io.env.HOME ?? io.env.USERPROFILE ?? ".", ".config"), "enid");
  return join(base, "cloud.json");
};
const sleep = (io: CloudIo, ms: number) => (io.sleep ?? ((t) => new Promise<void>((r) => setTimeout(r, t))))(ms);
const label = () =>
  `enid CLI on ${
    osHostname()
      .replace(/[^\x20-\x7e]/g, "?")
      .slice(0, 60) || "this computer"
  }`;

function openLink(io: CloudIo, url: string): void {
  if (io.open) return io.open(url);
  // No shell: the link is one argument. It was checked to be on the service's own origin.
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true })
      .on("error", () => undefined)
      .unref();
  } catch {
    // The link is printed: the owner can open it.
  }
}

/** The hosting service `enid login` signs in to when no address is given. */
export const DEFAULT_HOSTING = { name: "Nidlo", url: "https://cloud.nidlo.io" } as const;

/** The service's address: https, or http to this machine only. */
function serviceOrigin(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CloudExit(2, `"${raw}" is not a URL. Pass your hosting service's address, e.g. --cloud https://cloud.example.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local))
    throw new CloudExit(2, `Refusing to sign in to ${u.origin}: use https (plain http only for this machine).`);
  return u.origin;
}

/** A link the service gave: used only if it is on the service's own origin. */
function ownLink(origin: string, raw: unknown, what: string): string {
  const s = typeof raw === "string" ? raw : "";
  let ok: boolean;
  try {
    ok = new URL(s).origin === origin;
  } catch {
    ok = false;
  }
  if (!ok) throw new CloudExit(1, `${origin} gave a ${what} outside its own address. Check --cloud, or ENID_CLOUD_URL.`);
  // Normalized: what is printed and opened is the parsed link, never the raw string.
  return new URL(s).href;
}

async function request(
  io: CloudIo,
  url: string,
  method: "GET" | "POST",
  token: string | undefined,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  // An app's packed code goes as it is; everything else is JSON.
  const packed = body instanceof Uint8Array;
  let res: Response;
  try {
    res = await (io.fetch ?? fetch)(url, {
      method,
      // A redirect would carry the token to wherever it points: refuse it.
      redirect: "error",
      // A stalled server must not hang the CLI: the waits above are bounded only if each call is.
      signal: AbortSignal.timeout(packed ? UPLOAD_MS : REQUEST_MS),
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": packed ? "application/gzip" : "application/json" }),
      },
      ...(body === undefined ? {} : { body: packed ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }),
    });
  } catch (e) {
    throw new CloudExit(1, `Could not reach ${new URL(url).origin} (${plain((e as Error).message, 200)}).`);
  }
  const text = await res.text();
  let json: Json;
  try {
    json = text ? (JSON.parse(text) as Json) : {};
  } catch {
    throw new CloudExit(1, `${new URL(url).origin} answered ${res.status} with something other than JSON.`);
  }
  return { status: res.status, json };
}

const failed = (r: { status: number; json: Json }) =>
  new CloudExit(1, typeof r.json.error === "string" ? plain(r.json.error) : `HTTP ${r.status}`);

interface Config {
  cloud: string;
  token: string;
  email: string;
}

async function readConfig(io: CloudIo): Promise<Config | null> {
  let c: Partial<Config>;
  try {
    c = JSON.parse(await readFile(configFile(io), "utf8")) as Partial<Config>;
  } catch {
    return null;
  }
  if (typeof c.cloud !== "string" || typeof c.token !== "string" || !OWNER_TOKEN.test(c.token)) return null;
  return { cloud: serviceOrigin(c.cloud), token: c.token, email: String(c.email ?? "") };
}

/** Written whole or not at all, readable only by the owner from the first byte (a new file, then renamed). */
async function writePrivate(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(temp, 0o600);
  await rename(temp, file);
}

/** enid login [--cloud <url>] */
export async function login(io: CloudIo, cloudFlag: string | undefined): Promise<number> {
  const saved = await readConfig(io);
  const cloud = serviceOrigin(cloudFlag || io.env.ENID_CLOUD_URL || saved?.cloud || DEFAULT_HOSTING.url);
  const start = await request(io, `${cloud}/owner-api/login`, "POST", undefined, { label: label() });
  if (start.status !== 201 || typeof start.json.code !== "string" || typeof start.json.poll !== "string") throw failed(start);
  const approve = ownLink(cloud, start.json.approveUrl, "sign-in link");
  const poll = start.json.poll;
  io.err(`Approve this sign-in in your browser: ${approve}`);
  io.err(`Type this code there: ${plain(start.json.code, 20)}. Waiting...`);
  openLink(io, approve);
  const every = Math.max(1, Math.min(30, Number(start.json.intervalSeconds) || 3)) * 1000;
  const tries = Math.ceil((Math.max(60, Math.min(3600, Number(start.json.expiresInSeconds) || 600)) * 1000) / every);
  let hiccups = 0;
  for (let i = 0; i < tries; i++) {
    await sleep(io, every);
    // A dropped connection or a server error while waiting is tried again, a few times.
    const r = await request(io, `${cloud}/owner-api/login/poll`, "POST", undefined, { poll }).catch((e: unknown) => {
      if (++hiccups > 3) throw e;
      return { status: 503, json: {} as Json };
    });
    if (r.status === 202) continue;
    if (r.status >= 500 && ++hiccups <= 3) continue;
    if (r.status !== 200 || typeof r.json.token !== "string" || !OWNER_TOKEN.test(r.json.token)) throw failed(r);
    await writePrivate(configFile(io), { cloud, token: r.json.token, email: r.json.email });
    io.out(`Signed in to ${cloud} as ${plain(r.json.email, 254)}. Next: enid deploy --site <name>.`);
    return 0;
  }
  throw new CloudExit(1, "The sign-in was not approved in time. Run enid login again.");
}

/** enid logout: the token is revoked on the service and forgotten here. */
export async function logout(io: CloudIo): Promise<number> {
  // A sign-in that can no longer be used (an address this CLI now refuses) is still forgotten.
  const c = await readConfig(io).catch(async () => {
    await writePrivate(configFile(io), {});
    return null;
  });
  if (!c) {
    io.out("Not signed in.");
    return 0;
  }
  const r = await request(io, `${c.cloud}/owner-api/logout`, "POST", c.token, {}).catch(() => ({ status: 0, json: {} as Json }));
  await writePrivate(configFile(io), {});
  io.out(
    r.status === 200 || r.status === 401
      ? `Signed out of ${c.cloud}.`
      : `Forgot the sign-in here, but ${c.cloud} did not confirm it revoked it: revoke it in your dashboard.`,
  );
  return 0;
}

export interface DeployOptions {
  dir: string | undefined;
  site: string | undefined;
  plan: string | undefined;
  intent: string | undefined;
  prod: boolean;
  /** Also delete the site's pages and data that the local graph does not have, on a deploy with no earlier one to compare with. */
  prune: boolean;
}

/** A short-lived token on one of the owner's sites, and where the site's API is (https only). */
async function mintSiteToken(io: CloudIo, c: Config, siteId: string): Promise<{ token: string; api: string; url: string }> {
  const t = await request(io, `${c.cloud}/owner-api/sites/${siteId}/token`, "POST", c.token, { label: label() });
  if (t.status !== 201 || typeof t.json.token !== "string") throw failed(t);
  const info = (t.json.site ?? {}) as { url?: unknown; api?: unknown };
  // The service says where the site is; the site token goes there (https only), and nowhere else.
  const api = typeof info.api === "string" && info.api.startsWith("https://") ? info.api.replace(/\/+$/, "") : undefined;
  const url = typeof info.url === "string" ? info.url : undefined;
  if (!api || !url) throw new CloudExit(1, `${c.cloud} did not say where ${siteId} is.`);
  return { token: t.json.token, api, url };
}

/**
 * `--site <name>` on the site commands (history, rollback, pull, ...): instead of ENID_URL and
 * ENID_TOKEN, the sign-in from `enid login` gets a short-lived token on that site. The token can do
 * what the service allows a deploy (Nidlo: read the graph, change pages and data, publish, roll back).
 */
export async function siteAccess(io: CloudIo, siteId: string): Promise<{ origin: string; token: string }> {
  if (!SITE_NAME.test(siteId))
    throw new CloudExit(
      2,
      `"${siteId}" is not a site name: 3 to 24 lowercase letters, digits, and single hyphens, starting with a letter.`,
    );
  const c = await readConfig(io);
  if (!c) throw new CloudExit(2, `--site needs a sign-in: run enid login first, or use --url with ENID_TOKEN.`);
  const { token, api } = await mintSiteToken(io, c, siteId);
  const origin = new URL(api).origin;
  // The site commands call <origin>/_enid/api/...: a service that puts the API anywhere else is refused, not guessed at.
  if (api !== `${origin}/_enid/api`)
    throw new CloudExit(1, `${c.cloud} put ${siteId}'s API at ${plain(api, 200)}, not ${origin}/_enid/api.`);
  return { origin, token };
}

/**
 * An app with its own code: made on the first run, sent, and followed until it is live or not.
 * True when this version is live. The service builds it, and keeps the version before it live until
 * the new one answers, so stopping this command changes nothing there.
 */
async function deployApp(io: CloudIo, c: Config, siteId: string, known: Json | null): Promise<boolean> {
  const owner = (path: string, method: "GET" | "POST" = "GET", body?: unknown) =>
    request(io, `${c.cloud}/owner-api/${path}`, method, c.token, body);
  if (known && known.kind !== "app")
    throw new CloudExit(
      1,
      `This project has its own code, and ${siteId} is a site without any. Give the app a name of its own: enid deploy --site <new name>.`,
    );
  let packed: Awaited<ReturnType<typeof packApp>>;
  try {
    packed = await packApp(io.cwd);
  } catch (e) {
    if (e instanceof SourceError) throw new CloudExit(1, e.message);
    throw e;
  }
  if (!known) {
    const made = await owner("apps", "POST", { app: siteId });
    if (made.status === 404)
      throw new CloudExit(
        1,
        `${c.cloud} does not host apps with their own code yet. It runs sites without components/, actions/, and agents/.`,
      );
    if (made.status !== 201) throw failed(made);
    io.err(`Made the app ${siteId}.`);
  }
  const size = packed.data.length / 1024 / 1024;
  io.err(`Sending ${packed.files} files (${size < 0.1 ? "under 0.1" : size.toFixed(1)} MB)...`);
  const sent = await owner(`sites/${siteId}/builds`, "POST", new Uint8Array(packed.data));
  if (sent.status !== 201 || typeof sent.json.id !== "string") throw failed(sent);
  const path = `sites/${siteId}/builds/${encodeURIComponent(sent.json.id)}`;
  io.err("Sent. You can close this: it goes on without you, and your dashboard shows how it went.");

  let after = 0;
  let line = "";
  let said = "";
  let hiccups = 0;
  const show = (text: string, end = false) => {
    const lines = (line + text).split("\n");
    line = end ? "" : (lines.pop() ?? "");
    for (const l of lines) if (l || !end) io.err(`  ${plain(l, 2000)}`);
  };
  for (let waited = 0; waited < WAIT_FOR_VERSION_MS;) {
    const r = await owner(`${path}?after=${after}`).catch((e: unknown) => {
      if (++hiccups > 5) throw e;
      return { status: 503, json: {} as Json };
    });
    if (r.status !== 200) {
      // The service restarting, for example: asked again, a few times in a row.
      if (r.status < 500 || (r.status !== 503 && ++hiccups > 5)) throw failed(r);
    } else {
      hiccups = 0;
      const { state, says, message, log, next, more } = r.json;
      if (typeof log === "string") show(log);
      if (typeof next === "number" && next >= after) after = next;
      if (more === true) continue;
      const now = `${plain(says ?? state, 200)}.${typeof message === "string" && state === "queued" ? ` ${plain(message, 1000)}` : ""}`;
      if (now !== said && r.json.finishedAt === null) io.err((said = now));
      if (typeof r.json.finishedAt === "string") {
        show("", true);
        if (state === "live") {
          io.out(`Live: ${plain(r.json.url, 300)}`);
          return true;
        }
        io.err(
          typeof message === "string"
            ? message
                .split("\n")
                .map((l) => plain(l, 1000))
                .join("\n")
            : now,
        );
        return false;
      }
    }
    await sleep(io, 2000);
    waited += 2000;
  }
  throw new CloudExit(1, `${siteId}'s new version is still not done. Your dashboard shows how it goes.`);
}

/** enid deploy [dir] [--site <name>] [--plan <id>] [--intent "..."] [--prod] [--prune] */
export async function deploy(io: CloudIo, o: DeployOptions): Promise<number> {
  // 1. Whether the project has its own code: then the app itself is sent, not only its graph.
  let app: boolean;
  try {
    app = (await scanConventions(io.cwd)).length > 0;
  } catch (e) {
    // The build would stop at it, minutes later.
    if (e instanceof GenerateError) throw new CloudExit(1, e.message);
    throw e;
  }
  // 2. The local graph, as `enid pull` wrote it. An app may have none here: its pages are on the site.
  const dir = resolve(io.cwd, o.dir ?? "graph");
  let local: Awaited<ReturnType<typeof readSnapshot>> | null = null;
  try {
    local = await readSnapshot(dir);
  } catch (e) {
    const none = o.dir === undefined && !(await stat(dir).catch(() => null));
    if (e instanceof SnapshotError && !(app && none))
      throw new CloudExit(
        2,
        `${e.message}\nenid deploy sends the graph in ${dir}. Write it from your dev site first: ENID_URL=http://localhost:3000 ENID_TOKEN=$(enid token --dev-user owner) enid pull`,
      );
    if (!(e instanceof SnapshotError)) throw e;
  }
  // 3. Signed in, and which site.
  const c = await readConfig(io);
  if (!c)
    throw new CloudExit(
      2,
      `Sign in first: enid login (${DEFAULT_HOSTING.name}), or enid login --cloud <address> for another hosting service.`,
    );
  const owner = (path: string, method: "GET" | "POST" = "GET", body?: unknown) =>
    request(io, `${c.cloud}/owner-api/${path}`, method, c.token, body);
  const linkPath = join(io.cwd, LINK_FILE);
  // deployed: the version this project last published there; pending: its change set not yet known to be published.
  let link: { cloud?: string; site?: string; deployed?: string; pending?: string } = {};
  try {
    link = JSON.parse(await readFile(linkPath, "utf8")) as typeof link;
  } catch {
    link = {};
  }
  if (link.cloud !== c.cloud) link = {};
  const siteId = o.site ?? link.site;
  if (!siteId) {
    const mine = await owner("sites");
    if (mine.status !== 200) throw failed(mine);
    const names = ((mine.json.sites as { id: string }[] | undefined) ?? []).map((s) => s.id);
    throw new CloudExit(
      2,
      `Which site? Pass --site <name>: ${names.length ? `one of yours (${names.join(", ")}), or ` : ""}a new name to start a site.`,
    );
  }
  if (!SITE_NAME.test(siteId))
    throw new CloudExit(
      2,
      `"${siteId}" is not a site name: 3 to 24 lowercase letters, digits, and single hyphens, starting with a letter.`,
    );
  if (link.site !== siteId) link = { cloud: c.cloud, site: siteId };

  // 4. The site: started through checkout on the first run, then waited for.
  let s = await owner(`sites/${siteId}`);
  if (app || (s.status === 200 && s.json.kind === "app")) {
    if (s.status !== 200 && s.status !== 404) throw failed(s);
    const live = await deployApp(io, c, siteId, s.status === 200 ? s.json : null);
    await writePrivate(linkPath, link);
    if (!live) return 1;
    if (!local) return 0;
    s = await owner(`sites/${siteId}`);
    if (s.status !== 200) throw failed(s);
  } else if (s.status === 404) {
    const plans = await owner("plans");
    if (plans.status !== 200) throw failed(plans);
    const ids = ((plans.json.plans as { id: string }[] | undefined) ?? []).map((p) => p.id);
    const plan = o.plan ?? (ids.length === 1 ? ids[0] : undefined);
    if (!plan) throw new CloudExit(2, `${siteId} is a new site: pick its plan with --plan, one of ${ids.join(", ") || "(none offered)"}.`);
    const made = await owner("sites", "POST", { site: siteId, plan });
    if (made.status !== 201) throw failed(made);
    s = made;
  } else if (s.status !== 200) throw failed(s);
  if (s.json.status === "awaiting payment") {
    const pay = ownLink(c.cloud, s.json.checkoutUrl, "checkout link");
    io.err(`Starting ${siteId}: finish the payment in your browser: ${pay}`);
    io.err("The site is made as soon as it goes through. Waiting...");
    openLink(io, pay);
  }
  let said = String(s.json.status);
  for (let waited = 0; s.json.status !== "running"; waited += 5000) {
    if (s.json.status !== "awaiting payment" && s.json.status !== "starting")
      throw new CloudExit(1, `${siteId} is ${String(s.json.status)}: it takes no deploys now. See your dashboard.`);
    if (waited >= WAIT_FOR_SITE_MS)
      throw new CloudExit(1, `${siteId} is still ${String(s.json.status)}. Run enid deploy again once it is running.`);
    await sleep(io, 5000);
    s = await owner(`sites/${siteId}`);
    if (s.status !== 200) throw failed(s);
    if (String(s.json.status) !== said) io.err(`${siteId}: ${(said = String(s.json.status))}`);
  }
  await writePrivate(linkPath, link);
  if (!local) return 0;
  const graph = local.graph;

  // 5. A short-lived token on the site, and the change set, as `enid push` makes it.
  const { token, api, url } = await mintSiteToken(io, c, siteId);
  const origin = new URL(api).origin;
  const site = async (path: string, method: "GET" | "POST" = "GET", body?: unknown): Promise<Json> => {
    const r = await request(io, `${api}/${path}`, method, token, body);
    if (r.status >= 200 && r.status < 300) return r.json;
    if (r.status === 409 || r.status === 422) return { ...r.json, httpStatus: r.status };
    throw failed(r);
  };
  // A change set from an earlier deploy that was published since (from the site, or after approval): its version is the base now.
  if (link.pending) {
    const r = await request(io, `${api}/change-sets/${encodeURIComponent(link.pending)}`, "GET", token);
    const published = r.status === 200 && r.json.status === "published" && typeof r.json.resultVersion === "string";
    if (published) link = { ...link, deployed: String(r.json.resultVersion) };
    if (published || r.status === 404 || ["rejected", "invalid", "conflict"].includes(String(r.json.status))) delete link.pending;
  }
  let base: Json;
  if (link.deployed) {
    const r = await request(io, `${api}/graph/nodes?version=${encodeURIComponent(link.deployed)}`, "GET", token);
    if (r.status === 200) base = r.json;
    else if (r.status === 404) {
      io.err(
        `${siteId} no longer has version ${plain(link.deployed, 80)}, which this project last published: comparing with the site as it is now.`,
      );
      delete link.deployed;
      base = await site("graph/nodes");
    } else throw failed(r);
  } else base = await site("graph/nodes");
  const pick = (g: Graph): Graph => new Map([...g].filter(([, n]) => DEPLOYABLE.has(n.type)));
  const remote: Graph = new Map(
    ((base.nodes as SnapshotNode[] | undefined) ?? []).map((n) => [n.id, { type: n.type, data: n.data } as GraphNode]),
  );
  // Deletions are for what this project removed since it last published. With no earlier deploy to
  // compare with, the site's own pages and data (an owner's or an agent's) stay unless --prune; and a
  // node the local graph has as a type a deploy does not send is never deleted.
  const all = diffGraphs(pick(remote), pick(graph));
  const created = new Set(all.filter((op) => op.op === "createNode").map((op) => op.nodeId));
  const kept: string[] = [];
  const ops = all.filter((op) => {
    if (op.op !== "deleteNode" || created.has(op.nodeId)) return true;
    if (graph.has(op.nodeId)) return false;
    if (!link.deployed && !o.prune) {
      kept.push(op.nodeId);
      return false;
    }
    return true;
  });
  if (kept.length)
    io.err(
      `Kept on the site, not in ${dir}: ${kept.slice(0, 10).join(", ")}${kept.length > 10 ? ` and ${kept.length - 10} more` : ""}. To delete them too: enid deploy --prune.`,
    );
  const skipped = new Map<string, number>();
  for (const n of graph.values()) if (!DEPLOYABLE.has(n.type)) skipped.set(n.type, (skipped.get(n.type) ?? 0) + 1);
  if (skipped.size)
    io.err(
      `Not deployed (v1 deploys pages, content, and data; manage these on the site): ${[...skipped].map(([type, n]) => `${n} ${type}`).join(", ")}.`,
    );
  if (!ops.length) {
    io.out(`Nothing to deploy: ${url} already matches ${dir}.`);
    return 0;
  }
  if (ops.length > GRAPH_LIMITS.maxOps)
    throw new CloudExit(
      1,
      `The changes need ${ops.length} operations; one deploy holds at most ${GRAPH_LIMITS.maxOps}. Deploy them in smaller steps.`,
    );
  const cs = await site("change-sets", "POST", {
    intent: o.intent?.trim() || `enid deploy from ${osHostname().slice(0, 60)}`,
    ops,
    base: String(base.version),
  });
  const id = String(cs.id ?? "");
  const findings = ((cs.findings as { message: string }[] | undefined) ?? []).slice(0, 20).map((f) => `  ${plain(f.message)}`);
  if (cs.status === "conflict")
    throw new CloudExit(
      1,
      [
        `${siteId} was changed on the site since this project last published there:`,
        ...findings,
        "Pull it (enid pull with ENID_URL set to the site), bring your edits over, and deploy again.",
      ].join("\n"),
    );
  if (cs.status !== "approved" && cs.status !== "awaiting_approval")
    throw new CloudExit(
      1,
      [`The site refused the deploy (${plain(cs.status, 40)}${cs.reason ? `: ${plain(cs.reason, 200)}` : ""}):`, ...findings].join("\n"),
    );
  const preview = await site(`change-sets/${encodeURIComponent(id)}/preview`, "POST", {});
  const previewUrl =
    typeof preview.url === "string" && preview.url.startsWith("/") && !preview.url.startsWith("//")
      ? new URL(preview.url, origin).href
      : undefined;
  const lines = [
    `${siteId}: ${url}`,
    `Change set ${plain(id, 80)}: ${ops.length} operation${ops.length === 1 ? "" : "s"}, ${String(cs.status).replace("_", " ")}.`,
  ];
  if (previewUrl) lines.push(`Preview: ${previewUrl}`, "  (open it in a browser where you are signed in to your site)");
  if (cs.status === "awaiting_approval" || !o.prod) await writePrivate(linkPath, { ...link, pending: id });
  if (cs.status === "awaiting_approval") {
    lines.push("It waits for approval on the site before it can go live.");
    io.out(lines.join("\n"));
    return 0;
  }
  if (!o.prod) {
    lines.push("To make it live: enid deploy --prod (or publish it from the site).");
    io.out(lines.join("\n"));
    return 0;
  }
  const pub = await site(`change-sets/${encodeURIComponent(id)}/publish`, "POST", {});
  if (pub.status !== "published") {
    await writePrivate(linkPath, { ...link, pending: id });
    lines.push(`Not published: ${plain(typeof pub.error === "string" ? pub.error : (pub.reason ?? pub.status ?? "refused"), 300)}.`);
    io.out(lines.join("\n"));
    return 1;
  }
  const done = { ...link, deployed: String(pub.version) };
  delete done.pending;
  await writePrivate(linkPath, done);
  lines.push(`Live: ${url} (version ${String(pub.version)}).`);
  io.out(lines.join("\n"));
  return 0;
}
