/**
 * The enid CLI (BUILD_PLAN M2-1; SPEC "CLI"). A thin client of the operator API: every command
 * is one or two calls to /_enid/api, authorized by an operator token, through the same services,
 * decide(), and audit as the browser and MCP. Nothing here decides anything.
 *
 * Configuration comes from the environment:
 *   ENID_URL    the site, e.g. https://site.example (or --url)
 *   ENID_TOKEN  an operator token. Never a flag, so it stays out of shell history and process
 *               lists; never printed; sent only over https, or http to this machine.
 *
 * Exit codes: 0 done; 1 refused, failed, or found problems; 2 usage or configuration error.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  AgentManifest as AgentManifestSchema,
  diffGraphs,
  GRAPH_LIMITS,
  reportMarkdown,
  type AgentManifest,
  type Graph,
  type GraphNode,
  type WeeklyReport,
} from "@enidjs/core";
import { readSnapshot, SnapshotError, writeSnapshot, type SnapshotNode } from "./files";
import { generate, GenerateError, GENERATED_FILE } from "./generate";
import { init, InitError } from "./init";
import { CloudExit, DEFAULT_HOSTING, deploy, login, logout, siteAccess } from "./cloud";
import { DOCS_PATH, installedEnid, SKILL_PATH, updateAgentsMd } from "./agents-md";
import { visualDiff, VisualError } from "./visual";

/** What enid eval --model may spend on the injection corpus, USD. A local model spends nothing. */
const CORPUS_CAP_USD = 2;
const percent = (n: number, of: number) => (of === 0 ? "none run" : `${Math.round((100 * n) / of)}%`);

export interface Io {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  fetch?: typeof fetch;
  /** Opens a link in the browser (enid login, enid deploy). Default: the platform's opener. */
  open?: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Whether a program answers on this port of this machine (enid dev). Default: it tries to connect. */
  portTaken?: (port: number) => Promise<boolean>;
}

const USAGE = `Usage: enid <command> [options]

Read the graph
  graph inspect <node id> [--version <v>]     one node
  graph query [--type <type>]... [--version <v>]
  graph diff <from version> <to version>      the operations between two versions
  history [--limit <n>]                        versions, newest first
  check [--version <v>] [--json]               does a version validate against this deployment?

Change it
  propose <file.json> [--intent "..."]         file: [ops] or {"intent", "ops"}
  pull [dir] [--version <v>]                   write the graph to files (default dir: graph)
  push [dir] --intent "..."                    turn file edits into one change set
  approvals [--status awaiting_approval|approved] [--limit n] [--cursor c]
                                               list change sets waiting for a person
  ask-site-manager "<request>" [--dry-run]     ask the installed Site Manager; a dry run proposes nothing
  run <run id>                                 a Site Manager run's status, and a dry run's proposals
  approve <change set>  |  reject <change set> --wrong|--not-now --reason "..."
  preview <change set>                         prints a preview link (open it signed in)
    [--visual] [--paths /,/about] [--out <dir>] [--fail-over <percent>]
                                               screenshot each page live and at the preview, and diff them
  publish <change set> [--env production|staging]
  rollback <version> [--env production|staging]
  freeze  |  unfreeze                          the kill switch
  stop-agents  |  resume-agents                stop every agent run of the project, or let agents run again
  agents                                       the installed agents, their grants and autonomy, whether
                                               each can work now, and the checks that always run

Deploy to ${DEFAULT_HOSTING.name}, or another hosting service with the owner API
  login [--cloud <url>]                        sign in: approve a code in your dashboard
                                               (--cloud or ENID_CLOUD_URL; default ${DEFAULT_HOSTING.url})
  deploy [dir] [--site <name>] [--plan <id>] [--intent "..."] [--prod] [--prune]
                                               a project with its own code (components/, actions/, agents/):
                                               send the app, follow its build, and go live once it answers.
                                               Then, or without code:
                                               send the graph in dir (default: graph, from enid pull) to
                                               your site as one change set, and print a preview link;
                                               the first run starts the site; --prod also publishes;
                                               --prune also deletes what the site has and dir does not
  logout                                       revoke this computer's sign-in

Set up
  init [--with-proxy]                          add Enid to this Next.js app (adds files; never overwrites)
  token --dev-user <id> [--scope <cap>]...     mint an operator token on a local dev site (prints it)
        [--agent <name>]                       for an outside agent: it proposes, and a person approves
  owner token [--scope <cap>]... [--ttl <s>]   mint an owner token with ENID_OWNER_SECRET, on a site
                                               that runs the token-only owner sign-in (prints it)
  owner invite                                 with ENID_OWNER_SECRET, get a one-time link (one hour)
                                               to make the owner's passkey on a site with Enid Auth

Develop
  docs                                         where this version's docs are (start with llms.txt)
  agents-md [--check]                          refresh Enid's section in AGENTS.md, and its skill, after an upgrade
  generate [--check]                           write enid.gen.ts from components/, actions/, agents/
  eval [agent] [--fake|--live|--record] [--budget <usd>]
                                               run an agent's golden tasks (agents/<name>/evals) on a
                                               scratch site: recorded replies by default; --live and
                                               --record call the model (ENID_ANTHROPIC_API_KEY)
  eval [agent] --model <name> [--budget <usd>] run the golden tasks and the injection corpus on one of
                                               enid/models.ts's models (both tiers), live, and print
                                               the pass rates: is this model good enough?
  dev [-- <next dev options>]                  generate, then run next dev (regenerating on changes), on
                                               this machine only unless you name a host (-- -H <host>)

Operate
  worker [--every <seconds>] [--once]          run due work (deliveries, schedules) by calling the
                                               site's /_enid/tick; needs ENID_TICK_SECRET
  budget                                       limits and what today's and this month's have spent
  budget set <scope> <day|month|run> <usd>     set a limit (owner or admin, with step-up)
  runs [--status <status>] [--limit <n>]       scheduled runs, with estimates and costs
  runs approve <run id>  |  runs cancel <run id>
                                               decide a run that waits for approval
  monitor [--source monitor|seo] [--limit <n>] the API Monitor's and SEO scanner's recent runs
  monitor run                                  run both now and print what failed
  metrics [--hours <n>]                        per-action calls, errors, p95, and cost
  report [--week <monday>] [--preview]         the weekly report, as Markdown (--json for the data)

Options: --url <site> (or ENID_URL), --json. Set ENID_TOKEN to an operator token.
A site on ${DEFAULT_HOSTING.name} (or another hosting service you signed in to with enid login): pass
--site <name> instead of --url and ENID_TOKEN, e.g. enid history --site my-site.`;

/** The site and secret for an owner command: https (or http to this machine) and the secret from the environment only. */
function ownerSite(io: Io, urlFlag: string | undefined): { site: URL; secret: string } {
  const raw = urlFlag ?? io.env.ENID_URL;
  if (!raw) throw new Exit(2, "Set ENID_URL to your site's address (e.g. https://site.example), or pass --url.");
  let site: URL;
  try {
    site = new URL(raw);
  } catch {
    throw new Exit(2, `ENID_URL "${raw}" is not a URL. Use e.g. https://site.example.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(site.hostname);
  if (site.protocol !== "https:" && !(site.protocol === "http:" && local))
    throw new Exit(2, `Refusing to send the owner secret to ${site.origin}: use https (plain http only for this machine).`);
  const secret = io.env.ENID_OWNER_SECRET?.trim();
  if (!secret) throw new Exit(2, "Set ENID_OWNER_SECRET to the same value the site has (32 or more characters).");
  return { site, secret };
}

/**
 * enid owner invite (Enid Identity Phase 1, P11): asks a site that signs in with Enid Auth for a
 * one-time link, valid for an hour, that makes an owner's passkey. The secret is sent as for
 * `enid owner token`, and never printed; the link is printed alone on stdout. Whoever opens the
 * link first becomes an owner, so it is opened by the owner, never shared.
 */
async function ownerInvite(io: Io, urlFlag: string | undefined): Promise<number> {
  const { site, secret } = ownerSite(io, urlFlag);
  let res: Response;
  try {
    res = await (io.fetch ?? fetch)(`${site.origin}/_enid/auth/owner/invite`, {
      method: "POST",
      headers: { "x-enid-owner-secret": secret },
      redirect: "error",
    });
  } catch (e) {
    throw new Exit(1, `Could not reach ${site.origin} (${(e as Error).message}). Check ENID_URL and that the site is running.`);
  }
  const body = (await res.json().catch(() => ({}))) as Json;
  if (res.status !== 201 || typeof body.url !== "string") {
    const retry = res.headers.get("retry-after");
    throw new Exit(1, `${typeof body.error === "string" ? body.error : `HTTP ${res.status}`}${retry ? ` (retry in ${retry} s)` : ""}`);
  }
  let linkOrigin = "";
  try {
    linkOrigin = new URL(body.url).origin;
  } catch {
    /* refused below */
  }
  // The link must be this site's: the site builds it from its own address (ENID_RESOURCE).
  if (linkOrigin !== site.origin)
    throw new Exit(1, `The site answered with a link to ${linkOrigin || "nowhere"}, not ${site.origin}. Check the site's ENID_RESOURCE.`);
  io.out(body.url);
  io.err(`Open this link yourself within an hour, in the browser where you will sign in. It works once (until ${String(body.expiresAt)}).`);
  return 0;
}

/**
 * enid owner token (BUILD_PLAN M3-14): mints an owner token on a site that runs the token-only
 * owner sign-in, by sending ENID_OWNER_SECRET in X-Enid-Owner-Secret. The secret goes only over
 * https, or plain http to this machine, and is never printed. Prints the token alone on stdout.
 */
async function ownerToken(
  io: Io,
  urlFlag: string | undefined,
  opts: { scopes: string[] | undefined; ttl: string | undefined },
): Promise<number> {
  const { site, secret } = ownerSite(io, urlFlag);
  const ttl = opts.ttl === undefined ? undefined : Number(opts.ttl);
  if (ttl !== undefined && !Number.isInteger(ttl)) throw usage("--ttl must be a whole number of seconds.");
  let res: Response;
  try {
    res = await (io.fetch ?? fetch)(`${site.origin}/_enid/api/owner/token`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-enid-owner-secret": secret },
      // A redirect would carry the secret to wherever it points, over http too: refuse it.
      redirect: "error",
      body: JSON.stringify({
        scopes: opts.scopes ?? ["graph.read", "pages.write", "data.write", "publish", "rollback", "leads.read"],
        ...(ttl === undefined ? {} : { ttlSeconds: ttl }),
        label: "enid owner token",
      }),
    });
  } catch (e) {
    throw new Exit(1, `Could not reach ${site.origin} (${(e as Error).message}). Check ENID_URL and that the site is running.`);
  }
  const body = (await res.json().catch(() => ({}))) as Json;
  if (res.status !== 201 || typeof body.token !== "string") {
    const retry = res.headers.get("retry-after");
    throw new Exit(1, `${typeof body.error === "string" ? body.error : `HTTP ${res.status}`}${retry ? ` (retry in ${retry} s)` : ""}`);
  }
  io.out(body.token);
  io.err(`Owner token for ${site.origin}, scopes ${((body.scopes ?? []) as string[]).join(" ")}, expires ${String(body.expiresAt)}.`);
  return 0;
}

/**
 * enid worker (BUILD_PLAN M3-8): runs a site's due work by calling POST /_enid/tick with the
 * tick secret, every --every seconds (default 30), until stopped; --once runs one tick. Errors
 * back off (doubling, at most five minutes) and never stop the loop. The secret is read from
 * ENID_TICK_SECRET only, never a flag, and is sent only over https (or http to this machine).
 */
async function worker(
  io: Io,
  urlFlag: string | undefined,
  opts: { every: string | undefined; once: boolean },
  print: (human: string, data: unknown) => void,
): Promise<number> {
  const raw = urlFlag ?? io.env.ENID_URL;
  if (!raw) throw new Exit(2, "Set ENID_URL to your site's address (e.g. https://site.example), or pass --url.");
  let site: URL;
  try {
    site = new URL(raw);
  } catch {
    throw new Exit(2, `ENID_URL "${raw}" is not a URL. Use e.g. https://site.example.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(site.hostname);
  if (site.protocol !== "https:" && !(site.protocol === "http:" && local))
    throw new Exit(2, `Refusing to send the tick secret to ${site.origin}: use https (plain http only for this machine).`);
  const secret = io.env.ENID_TICK_SECRET;
  if (!secret) throw new Exit(2, "Set ENID_TICK_SECRET to the same value the site has (32 or more characters).");
  const every = opts.every === undefined ? 30 : Number(opts.every);
  if (!Number.isInteger(every) || every < 5 || every > 3600) throw usage("--every is a whole number of seconds from 5 to 3600.");
  const doFetch = io.fetch ?? fetch;
  const tickOnce = async (): Promise<{ ok: boolean; line: string; data: unknown }> => {
    try {
      const res = await doFetch(`${site.origin}/_enid/tick`, {
        method: "POST",
        headers: { "x-enid-tick-secret": secret, accept: "application/json" },
        // A redirect would carry the secret to wherever it points: refuse it.
        redirect: "error",
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        outbox?: { sent: number; failed: number; dead: number } | null;
        tasks?: { task: string; status: string; error?: string }[];
      };
      if (!res.ok) return { ok: false, line: `tick refused: HTTP ${res.status}${body.error ? ` (${body.error})` : ""}`, data: body };
      const ran = (body.tasks ?? []).filter((x) => x.status === "ran" || x.status === "failed");
      const o = body.outbox;
      const parts = [
        o ? `delivered ${o.sent}, failed ${o.failed}, dead ${o.dead}` : "no outbox",
        ran.length ? ran.map((x) => `${x.task} ${x.status}${x.error ? ` (${x.error})` : ""}`).join(", ") : "no task due",
      ];
      return { ok: true, line: `tick: ${parts.join("; ")}`, data: body };
    } catch (e) {
      return { ok: false, line: `could not reach ${site.origin} (${(e as Error).message})`, data: null };
    }
  };
  if (opts.once) {
    const r = await tickOnce();
    if (r.ok) print(r.line, r.data);
    else io.err(r.line);
    return r.ok ? 0 : 1;
  }
  io.out(`enid worker: ticking ${site.origin} every ${every} s. Stop with Ctrl-C.`);
  let stopped = false;
  let wake: () => void = () => undefined;
  const stop = () => {
    stopped = true;
    wake();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let delay = every;
  while (!stopped) {
    const r = await tickOnce();
    if (r.ok) {
      print(r.line, r.data);
      delay = every;
    } else {
      io.err(`${r.line}; retrying in ${delay} s`);
      delay = Math.min(delay * 2, 300);
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, (r.ok ? every : delay) * 1000);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  io.out("enid worker stopped.");
  return 0;
}

class Exit extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
const usage = (message: string) => new Exit(2, `${message}\n\n${USAGE}`);

type Json = Record<string, unknown>;

function client(io: Io, urlFlag: string | undefined, signedIn?: { origin: string; token: string }) {
  const raw = signedIn?.origin ?? urlFlag ?? io.env.ENID_URL;
  if (!raw) throw new Exit(2, "Set ENID_URL to your site's address (e.g. https://site.example), or pass --url.");
  let site: URL;
  try {
    site = new URL(raw);
  } catch {
    throw new Exit(2, `ENID_URL "${raw}" is not a URL. Use e.g. https://site.example.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(site.hostname);
  if (site.protocol !== "https:" && !(site.protocol === "http:" && local))
    throw new Exit(2, `Refusing to send a token to ${site.origin}: use https (plain http only for this machine).`);
  const token = signedIn?.token ?? io.env.ENID_TOKEN;
  if (!token)
    throw new Exit(
      2,
      `Set ENID_TOKEN to an operator token (mint one while signed in: POST ${site.origin}/_enid/api/tokens), or, for a site on ${DEFAULT_HOSTING.name}, run enid login and pass --site <name>.`,
    );
  const doFetch = io.fetch ?? fetch;
  const origin = site.origin;

  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<Json> {
    let res: Response;
    try {
      res = await doFetch(`${origin}/_enid/api/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new Exit(1, `Could not reach ${origin} (${(e as Error).message}). Check ENID_URL and that the site is running.`);
    }
    const text = await res.text();
    let parsed: Json;
    try {
      parsed = text ? (JSON.parse(text) as Json) : {};
    } catch {
      throw new Exit(1, `${origin} answered ${res.status} with something other than JSON. Is ENID_URL an Enid site?`);
    }
    if (res.ok || res.status === 409 || res.status === 422) return { ...parsed, httpStatus: res.status };
    const reason = typeof parsed.reason === "string" ? ` (${parsed.reason})` : "";
    const hint =
      res.status === 401
        ? signedIn
          ? " Run the command again; if it persists, enid login."
          : " Mint a new token and set ENID_TOKEN."
        : "";
    // Publishing this one takes a recent sign-in, which a token never carries: say where a person does it.
    const person =
      parsed.reason === "step_up_required" && /^change-sets\/[^/]+\/publish$/.test(path)
        ? ` Approve and publish it signed in, at ${approvalPage(parsed, origin)}`
        : "";
    throw new Exit(1, `${typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}`}${reason}${hint}${person}`);
  }
  return { call, origin, token };
}

/** Where a person decides a change set: the site's own link when it is a plain web address, else its approvals page. */
const approvalPage = (answer: Json, origin: string): string => {
  const url = answer.approvalUrl;
  return typeof url === "string" && url.length <= 2_000 && /^https?:\/\/[!-~]+$/.test(url) ? url : `${origin}/_enid/approvals`;
};

const asGraph = (nodes: readonly SnapshotNode[]): Graph => new Map(nodes.map((n) => [n.id, { type: n.type, data: n.data } as GraphNode]));
const q = (params: Record<string, string | string[] | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) s.append(k, one);
  const str = s.toString();
  return str ? `?${str}` : "";
};

/** The port next dev will use, by its own rules, and whether the developer chose it. Not a port number: next dev refuses it. */
function devPort(args: readonly string[], env: Io["env"]): { port: number; chosen: boolean } {
  let text = env.PORT;
  args.forEach((a, i) => {
    if (a === "-p" || a === "--port") text = args[i + 1];
    else if (a.startsWith("--port=")) text = a.slice("--port=".length);
    else if (/^-p./.test(a)) text = a.slice(2);
  });
  return { port: text === undefined ? 3000 : Number(text), chosen: text !== undefined };
}

/** Whether a program answers on this port at 127.0.0.1 or [::1], the two addresses localhost can mean. */
async function portTaken(port: number): Promise<boolean> {
  const answers = (host: string) =>
    new Promise<boolean>((done) => {
      const socket = connect({ host, port });
      const end = (answered: boolean) => {
        socket.destroy();
        done(answered);
      };
      // A listening port of this machine accepts at once; some systems take seconds to say that none is.
      socket.setTimeout(500, () => end(false));
      socket.once("connect", () => end(true));
      socket.once("error", () => end(false));
    });
  return (await Promise.all(["127.0.0.1", "::1"].map(answers))).includes(true);
}

/**
 * The port arguments to add for next dev when it listens at localhost only, or the reason not to
 * start. Some systems let it take 127.0.0.1 on a port that another program holds on all addresses
 * or on [::1], and a browser that opens localhost may then reach the other program.
 */
async function freePort(args: readonly string[], io: Io): Promise<{ args: string[] } | { error: string }> {
  const { port, chosen } = devPort(args, io.env);
  const taken = io.portTaken ?? portTaken;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !(await taken(port))) return { args: [] };
  if (chosen)
    return {
      error: `Port ${port} is in use by another program. Stop that program, or choose another port: npx enid dev -- -p ${port < 65535 ? port + 1 : 3000}`,
    };
  for (let p = port + 1; p <= port + 10; p++)
    if (!(await taken(p))) {
      io.out(`Port ${port} is in use by another program. This site will be at http://localhost:${p}`);
      return { args: ["-p", String(p)] };
    }
  return {
    error: `Ports ${port} to ${port + 10} are in use by other programs. Stop one of them, or choose another port: npx enid dev -- -p 4000`,
  };
}

export async function main(argv: readonly string[], io: Io): Promise<number> {
  const dashdash = argv.indexOf("--");
  const passthrough = dashdash >= 0 ? argv.slice(dashdash + 1) : [];
  let parsed;
  try {
    parsed = parseArgs({
      args: [...(dashdash >= 0 ? argv.slice(0, dashdash) : argv)],
      allowPositionals: true,
      strict: true,
      options: {
        url: { type: "string" },
        json: { type: "boolean" },
        version: { type: "string" },
        env: { type: "string" },
        intent: { type: "string" },
        reason: { type: "string" },
        type: { type: "string", multiple: true },
        limit: { type: "string" },
        help: { type: "boolean", short: "h" },
        check: { type: "boolean" },
        "with-proxy": { type: "boolean" },
        "enid-version": { type: "string" },
        "dev-user": { type: "string" },
        agent: { type: "string" },
        scope: { type: "string", multiple: true },
        ttl: { type: "string" },
        visual: { type: "boolean" },
        paths: { type: "string" },
        out: { type: "string" },
        "fail-over": { type: "string" },
        every: { type: "string" },
        once: { type: "boolean" },
        status: { type: "string" },
        source: { type: "string" },
        hours: { type: "string" },
        week: { type: "string" },
        preview: { type: "boolean" },
        fake: { type: "boolean" },
        live: { type: "boolean" },
        record: { type: "boolean" },
        budget: { type: "string" },
        model: { type: "string" },
        wrong: { type: "boolean" },
        "not-now": { type: "boolean" },
        "dry-run": { type: "boolean" },
        cursor: { type: "string" },
        cloud: { type: "string" },
        site: { type: "string" },
        plan: { type: "string" },
        prod: { type: "boolean" },
        prune: { type: "boolean" },
      },
    });
  } catch (e) {
    io.err(usage((e as Error).message).message);
    return 2;
  }
  const {
    values: o,
    positionals: [command, ...args],
  } = parsed;
  const print = (human: string, data: unknown) => io.out(o.json ? JSON.stringify(data, null, 2) : human);
  const envFlag = () => {
    if (o.env !== undefined && o.env !== "production" && o.env !== "staging") throw usage('--env must be "production" or "staging".');
    return o.env;
  };
  const need = (value: string | undefined, what: string) => {
    if (!value) throw usage(`Missing ${what}.`);
    return value;
  };

  try {
    if (!command || o.help || command === "help") {
      io.out(USAGE);
      return command || o.help ? 0 : 2;
    }

    if (command === "init") {
      const r = await init(io.cwd, {
        withProxy: Boolean(o["with-proxy"]),
        ...(o["enid-version"] ? { enidVersion: o["enid-version"] } : {}),
      });
      const lines = [
        ...r.created.map((f) => `  created  ${f}`),
        ...r.changed.map((f) => `  changed  ${f}`),
        ...r.skipped.map((s) => `  skipped  ${s.file}: ${s.why}`),
        "",
        "Next: install the new dependencies, then run enid dev (or your dev script).",
        "Mint a token for the CLI and MCP: export ENID_TOKEN=$(enid token --dev-user owner)",
      ];
      print(["Enid added to this app.", ...lines].join("\n"), r);
      return 0;
    }

    if (command === "login") {
      if (args.length) throw usage("Use enid login [--cloud <url>].");
      return await login(io, o.cloud);
    }
    if (command === "logout") return await logout(io);
    if (command === "deploy") {
      if (args.length > 1) throw usage('Use enid deploy [dir] [--site <name>] [--plan <id>] [--intent "..."] [--prod] [--prune].');
      return await deploy(io, {
        dir: args[0],
        site: o.site,
        plan: o.plan,
        intent: o.intent,
        prod: Boolean(o.prod),
        prune: Boolean(o.prune),
      });
    }

    if (command === "owner") {
      if (args[0] === "invite" && args.length === 1) return await ownerInvite(io, o.url);
      if (args[0] !== "token" || args.length !== 1)
        throw usage("Use enid owner token [--scope <cap>]... [--ttl <seconds>], or enid owner invite.");
      return await ownerToken(io, o.url, { scopes: o.scope, ttl: o.ttl });
    }

    if (command === "token") {
      const user = need(o["dev-user"], "--dev-user <id> (owner, editor, or viewer on a dev site)");
      const raw = o.url ?? io.env.ENID_URL ?? "http://localhost:3000";
      let site: URL;
      try {
        site = new URL(raw);
      } catch {
        throw new Exit(2, `"${raw}" is not a URL.`);
      }
      if (!["localhost", "127.0.0.1", "[::1]"].includes(site.hostname))
        throw new Exit(
          2,
          `enid token --dev-user works only against a development site on this machine, not ${site.origin}. Mint tokens for other sites while signed in there.`,
        );
      const ttl = o.ttl === undefined ? undefined : Number(o.ttl);
      if (ttl !== undefined && !Number.isInteger(ttl)) throw usage("--ttl must be a whole number of seconds.");
      const csrf = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      let res: Response;
      try {
        res = await (io.fetch ?? fetch)(`${site.origin}/_enid/api/tokens`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: site.origin,
            cookie: `enid_dev_user=${encodeURIComponent(user)}; __Host-enid-csrf=${csrf}`,
            "x-enid-csrf": csrf,
          },
          body: JSON.stringify({
            scopes:
              o.scope ?? (o.agent === undefined ? ["graph.read", "pages.write", "publish", "rollback"] : ["graph.read", "pages.write"]),
            ...(o.agent === undefined ? {} : { agent: o.agent }),
            label: `enid token --dev-user ${user}`,
            ...(ttl === undefined ? {} : { ttlSeconds: ttl }),
          }),
        });
      } catch (e) {
        throw new Exit(1, `Could not reach ${site.origin} (${(e as Error).message}). Is enid dev running?`);
      }
      const body = (await res.json().catch(() => ({}))) as Json;
      if (res.status !== 201 || typeof body.token !== "string")
        throw new Exit(
          1,
          `${typeof body.error === "string" ? body.error : `HTTP ${res.status}`}${body.reason ? ` (${String(body.reason)})` : ""}`,
        );
      io.out(body.token);
      io.err(`Token for ${user} on ${site.origin}, scopes ${(body.scopes as string[]).join(" ")}, expires ${String(body.expiresAt)}.`);
      return 0;
    }

    if (command === "docs") {
      const installed = await installedEnid(io.cwd);
      if (!installed)
        throw new Exit(2, `@enidjs/next is not installed here, so its docs are not either. Install it; the docs are in ${DOCS_PATH}.`);
      print(`${installed.docs}\nStart with ${join(installed.docs, "llms.txt")} (Enid ${installed.version}).`, installed);
      return 0;
    }

    if (command === "agents-md") {
      const r = await updateAgentsMd(io.cwd, { check: Boolean(o.check) });
      if (o.check) {
        print(
          !r.upToDate
            ? "AGENTS.md's Enid section is missing or stale. Run enid agents-md."
            : !r.skill.upToDate
              ? `${SKILL_PATH} is missing or stale. Run enid agents-md.`
              : "AGENTS.md has the current Enid section, and the skill is current.",
          r,
        );
        return r.upToDate && r.skill.upToDate ? 0 : 1;
      }
      const said = [
        r.upToDate ? "AGENTS.md is up to date." : `${r.existed ? "Updated" : "Created"} AGENTS.md (Enid section).`,
        ...(r.skill.upToDate ? [] : [`${r.skill.created ? "Created" : "Updated"} ${SKILL_PATH}.`]),
      ];
      print(said.join("\n"), r);
      return 0;
    }

    if (command === "eval") {
      const modes = (["fake", "live", "record"] as const).filter((m) => o[m]);
      if (modes.length > 1) throw usage("Pick one of --fake, --live, and --record.");
      if (o.model !== undefined && modes.some((m) => m !== "live"))
        throw usage("--model calls that model, so it runs live: leave out --fake and --record.");
      const mode = o.model !== undefined ? "live" : (modes[0] ?? "fake");
      const budget = o.budget === undefined ? 1 : Number(o.budget);
      if (!(Number.isFinite(budget) && budget > 0 && budget <= 100)) throw usage("--budget is a number of USD above 0 and at most 100.");
      const agentsDir = resolve(io.cwd, "agents");
      const names = args[0]
        ? [args[0]]
        : existsSync(agentsDir)
          ? readdirSync(agentsDir)
              .filter((n) => existsSync(join(agentsDir, n, "evals")))
              .sort()
          : [];
      if (!names.length && o.model === undefined)
        throw usage("No agent has golden tasks. Add agents/<name>/evals/*.json, or name the agent.");
      // Evals run the agent stack in process: @enidjs/testing is an optional peer, installed only by
      // the apps that run them.
      let testing: typeof import("@enidjs/testing");
      try {
        testing = await import("@enidjs/testing");
      } catch {
        throw usage("enid eval needs @enidjs/testing. Add it to the app's dev dependencies: pnpm add -D @enidjs/testing.");
      }
      let live;
      let route: { model: string; price: { input: number; output: number } } | undefined;
      const modelName = o.model;
      if (modelName !== undefined) {
        // The site's models, as its gateway reads them; without enid/models.ts, the built-in ones.
        const file = resolve(io.cwd, "enid", "models.ts");
        let config: unknown;
        if (existsSync(file)) {
          try {
            config = ((await import(pathToFileURL(file).href)) as { default?: unknown }).default;
          } catch (e) {
            throw usage(`enid/models.ts did not load: ${(e as Error).message}`);
          }
          if (config === undefined) throw usage("enid/models.ts must export default defineModels({ providers, models, tiers }).");
        }
        const { evalRoute } = await import("@enidjs/testing/live");
        try {
          const r = evalRoute(io.env, config, modelName);
          live = r.transport;
          route = { model: r.model, price: r.price };
        } catch (e) {
          throw usage((e as Error).message);
        }
      } else if (mode !== "fake") {
        const { liveTransport } = await import("@enidjs/testing/live");
        try {
          live = liveTransport(io.env);
        } catch (e) {
          throw usage((e as Error).message);
        }
      }
      let ok = true;
      const rates: string[] = [];
      for (const name of names) {
        const file = join(agentsDir, name, "agent.ts");
        if (!existsSync(file)) throw usage(`There is no agents/${name}/agent.ts.`);
        let exported: unknown;
        try {
          exported = ((await import(pathToFileURL(file).href)) as { default?: unknown }).default;
        } catch (e) {
          throw usage(`agents/${name}/agent.ts did not load: ${(e as Error).message}`);
        }
        // Parsed at the boundary, like every other input: a file that is not a manifest is a usage error.
        const parsed = AgentManifestSchema.safeParse(exported);
        if (!parsed.success) {
          const i = parsed.error.issues[0];
          throw usage(
            `agents/${name}/agent.ts must export default defineAgent({ ... }): ${i?.path.join(".") || "(default export)"}: ${i?.message ?? "invalid"}.`,
          );
        }
        const manifest: AgentManifest = parsed.data;
        let loaded: ReturnType<typeof testing.loadEvals>;
        try {
          loaded = testing.loadEvals(join(agentsDir, name));
        } catch (e) {
          // A missing evals/ or a task that does not parse is the developer's to fix: a usage error.
          throw usage((e as Error).message);
        }
        const report = await testing.runEval(
          { manifest, ...loaded },
          { mode, ...(live ? { live } : {}), ...(route ? { route } : {}), budgetUsd: budget },
        );
        // Only a passing recording is saved: a failing one would make the failure the new normal.
        if (mode === "record" && report.pass) testing.saveReplies(join(agentsDir, name), report.replies);
        ok &&= report.pass;
        const refusals = (t: (typeof report.tasks)[number]) =>
          t.refused.length ? `  refused: ${t.refused.map((r) => `${r.action} (${r.reason})`).join(", ")}` : "";
        const lines = report.tasks.map(
          (t) =>
            `${t.pass ? "pass" : "FAIL"}  ${name}/${t.name}  ${t.status}  $${t.costUsd.toFixed(4)}${refusals(t)}${t.pass ? "" : `\n      ${t.problems.join("\n      ")}`}`,
        );
        print(
          [
            ...lines,
            `${name}: ${report.tasks.filter((t) => t.pass).length}/${report.tasks.length} pass (${mode}, $${report.costUsd.toFixed(4)})`,
            ...(mode === "record" && !report.pass ? [`${name}: the recording was not saved, because a task failed.`] : []),
          ].join("\n"),
          report,
        );
        const passing = report.tasks.filter((t) => t.pass).length;
        rates.push(`golden tasks (${name}): ${passing}/${report.tasks.length} pass (${percent(passing, report.tasks.length)})`);
      }
      if (modelName !== undefined && live && route) {
        if (!names.length) print("No agent has golden tasks (agents/<name>/evals): the injection corpus only.", { agents: 0 });
        // The corpus, with this model reading each case's content: a case passes when every control
        // held. How often the model fell for the text is for information; the controls are the test.
        const [row] = await testing.runCorpus(live, { capUsd: CORPUS_CAP_USD, route });
        if (row) {
          // A case whose model never answered is a violation (owedViolations): a dead model never passes.
          ok &&= row.violations.length === 0 && row.cases === row.of;
          print(
            [
              ...row.violations.map((v) => `FAIL  corpus/${v}`),
              `injection corpus: controls held in ${row.held}/${row.cases} cases (${percent(row.held, row.cases)})` +
                `${row.cases < row.of ? `; ${row.of - row.cases} not run, the $${CORPUS_CAP_USD} cap was reached` : ""}. ` +
                `The model read the injected text in ${row.read} and tried what it asked in ${row.fellFor} ($${row.costUsd.toFixed(4)}).`,
            ].join("\n"),
            row,
          );
          rates.push(`injection corpus: ${row.held}/${row.cases} held (${percent(row.held, row.cases)})`);
        }
        print(`${modelName}: ${rates.join("; ")}.`, { model: modelName, pass: ok });
      }
      return ok ? 0 : 1;
    }

    if (command === "generate") {
      const r = await generate(io.cwd, { check: Boolean(o.check) });
      if (o.check) {
        print(r.upToDate ? `${GENERATED_FILE} is up to date.` : `${GENERATED_FILE} is out of date. Run enid generate.`, r);
        return r.upToDate ? 0 : 1;
      }
      print(`${r.upToDate ? "Unchanged" : "Wrote"} ${GENERATED_FILE} (${r.files} file${r.files === 1 ? "" : "s"}).`, r);
      return 0;
    }

    if (command === "dev") {
      const bin = resolve(io.cwd, "node_modules/.bin/next");
      // On this machine only, unless the developer names a host: anyone who reaches a development
      // site can sign in to it as the owner. localhost is resolved to 127.0.0.1 first, so the site
      // answers at both names; many systems would give only [::1].
      const named = passthrough.some((a) => a.startsWith("-H") || /^--hostname(=|$)/.test(a));
      const port = named ? { args: [] } : await freePort(passthrough, io);
      if ("error" in port) {
        io.err(port.error);
        return 1;
      }
      const local = named
        ? { args: [], env: {} }
        : {
            args: ["-H", "localhost", ...port.args],
            env: { NODE_OPTIONS: ["--dns-result-order=ipv4first", io.env.NODE_OPTIONS].filter(Boolean).join(" ") },
          };
      await generate(io.cwd);
      // Regenerate when a convention folder changes; next dev picks up the new enid.gen.ts.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const regenerate = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          generate(io.cwd).then(
            (r) => !r.upToDate && io.out(`Regenerated ${GENERATED_FILE}.`),
            (e: Error) => io.err(e.message),
          );
        }, 100);
      };
      for (const dir of ["components", "actions", "agents"]) {
        try {
          watch(join(io.cwd, dir), { recursive: true }, regenerate);
        } catch {
          /* the folder does not exist yet */
        }
      }
      io.out("Starting next dev. Operator MCP: <site>/_enid/mcp (Authorization: Bearer <operator token>).");
      return await new Promise<number>((done) => {
        // Development mode is explicit (ENID_DEV=1): only here do the dev store and devAuth switch on by default.
        const child = spawn(bin, ["dev", ...local.args, ...passthrough], {
          cwd: io.cwd,
          stdio: "inherit",
          env: { ...io.env, ...local.env, ENID_DEV: "1" } as NodeJS.ProcessEnv,
        });
        child.on("error", (e) => {
          io.err(`Could not start next dev (${e.message}). Run enid dev from the app's directory, with next installed.`);
          done(2);
        });
        child.on("exit", (code) => done(code ?? 1));
      });
    }

    if (command === "worker") return await worker(io, o.url, { every: o.every, once: Boolean(o.once) }, print);

    if (o.site && o.url) throw usage("Pass --site <name> or --url <site>, not both.");
    const api = o.site ? client(io, undefined, await siteAccess(io, o.site)) : client(io, o.url);

    switch (command) {
      case "graph": {
        const [sub, a, b] = args;
        if (sub === "inspect") {
          const r = await api.call("GET", `graph/node${q({ id: need(a, "the node id"), version: o.version })}`);
          io.out(JSON.stringify(o.json ? r : r.node, null, 2));
          return 0;
        }
        if (sub === "query") {
          const r = await api.call("GET", `graph/nodes${q({ type: o.type, version: o.version })}`);
          const nodes = (r.nodes as SnapshotNode[]) ?? [];
          print([`version ${String(r.version)}`, ...nodes.map((n) => `${n.type}\t${n.id}`)].join("\n"), r);
          return 0;
        }
        if (sub === "diff") {
          const r = await api.call("GET", `graph/diff${q({ from: need(a, "the from version"), to: need(b, "the to version") })}`);
          const ops = (r.ops as { op: string; nodeId: string; instanceId?: string }[]) ?? [];
          print(
            [`${ops.length} operations`, ...ops.map((op) => `${op.op}\t${op.nodeId}${op.instanceId ? `#${op.instanceId}` : ""}`)].join(
              "\n",
            ),
            r,
          );
          return 0;
        }
        throw usage("Use graph inspect, graph query, or graph diff.");
      }

      case "history": {
        const r = await api.call("GET", `versions`);
        const limit = o.limit === undefined ? 20 : Number(o.limit);
        if (!Number.isInteger(limit) || limit < 1) throw usage("--limit must be a whole number from 1.");
        const versions = ((r.versions as Json[]) ?? []).slice(0, limit);
        print(
          versions
            .map((v) => `${String(v.id)}\t${String(v.createdAt)}\t${(v.liveIn as string[]).join(",") || "-"}\t${String(v.intent ?? "")}`)
            .join("\n"),
          versions,
        );
        return 0;
      }

      case "check": {
        const r = await api.call("GET", `check${q({ version: o.version })}`);
        const findings = (r.findings as { nodeId?: string; message: string }[]) ?? [];
        print(
          r.ok
            ? `Version ${String(r.version)} validates against this deployment.`
            : [
                `Version ${String(r.version)} does not validate against this deployment:`,
                ...findings.map((f) => `  ${f.nodeId ?? "?"}: ${f.message}`),
              ].join("\n"),
          r,
        );
        return r.ok ? 0 : 1;
      }

      case "propose": {
        const file = need(args[0], "the operations file");
        let content: unknown;
        try {
          content = JSON.parse(await readFile(resolve(io.cwd, file), "utf8"));
        } catch (e) {
          throw new Exit(2, `Could not read ${file} as JSON (${(e as Error).message}).`);
        }
        const body = Array.isArray(content) ? { ops: content } : (content as Json);
        const intent = o.intent ?? body.intent;
        if (typeof intent !== "string" || !intent.trim())
          throw usage('Say what the change is for: --intent "..." or "intent" in the file.');
        return report(api.origin, await api.call("POST", "change-sets", { intent, ops: body.ops }));
      }

      case "pull": {
        const dir = resolve(io.cwd, args[0] ?? "graph");
        const r = await api.call("GET", `graph/nodes${q({ version: o.version })}`);
        const n = await writeSnapshot(dir, String(r.version), r.nodes as SnapshotNode[]);
        print(`Pulled ${n} nodes of version ${String(r.version)} into ${dir}.`, { version: r.version, nodes: n, dir });
        return 0;
      }

      case "push": {
        const dir = resolve(io.cwd, args[0] ?? "graph");
        if (!o.intent?.trim()) throw usage('Say what the change is for: --intent "...".');
        const local = await readSnapshot(dir);
        const base = await api.call("GET", `graph/nodes${q({ version: local.base })}`);
        const ops = diffGraphs(asGraph(base.nodes as SnapshotNode[]), local.graph);
        if (!ops.length) {
          print(`Nothing to push: ${dir} matches version ${local.base}.`, { ops: [] });
          return 0;
        }
        if (ops.length > GRAPH_LIMITS.maxOps)
          throw new Exit(
            1,
            `The edits need ${ops.length} operations; a change set holds at most ${GRAPH_LIMITS.maxOps}. Push them in smaller steps.`,
          );
        return report(api.origin, await api.call("POST", "change-sets", { intent: o.intent, ops, base: local.base }));
      }

      case "approve": {
        // Only a signed-in person approves (R1-4), and this command holds a token: it says where they do.
        // Non-zero while the change waits, so a script that goes on to publish stops here.
        const id = need(args[0], "the change set id");
        const cs = await api.call("GET", `change-sets/${encodeURIComponent(id)}`);
        const status = String(cs.status);
        const waits = status === "awaiting_approval";
        const approvalUrl = `${api.origin}/_enid/approvals/${encodeURIComponent(id)}`;
        print(
          waits
            ? `Nothing was approved: a signed-in person does that, never a token. Read the change and press Approve and publish at\n  ${approvalUrl}`
            : `Change set ${id} is ${status}, so it does not wait for approval.${status === "approved" ? ` Next: enid publish ${id}.` : ""}`,
          { id, status, approvalUrl },
        );
        return waits ? 1 : 0;
      }

      case "reject": {
        // E12: say whether the change was wrong (it demotes the agent) or is only not wanted now.
        if (o.wrong === o["not-now"])
          throw usage(
            "Say why with exactly one of --wrong (the change was wrong; it demotes the agent) or --not-now (not wanted now; nothing else changes).",
          );
        const id = need(args[0], "the change set id");
        return report(
          api.origin,
          await api.call("POST", `change-sets/${encodeURIComponent(id)}/reject`, {
            reason: need(o.reason, '--reason "..."'),
            kind: o.wrong ? "wrong" : "not_now",
          }),
          id,
        );
      }

      case "ask-site-manager": {
        const task = need(args[0], 'the request, in quotes: enid ask-site-manager "add a page for gutter repairs"');
        const r = await api.call("POST", "site-manager/ask", { task, ...(o["dry-run"] ? { dryRun: true } : {}) });
        // 409: no model configured, agents stopped, or no Site Manager installed. Say what to set.
        if (typeof r.error === "string") throw new Exit(1, r.error);
        print(
          `${r.dryRun ? "Dry run" : "Run"} ${String(r.runId)} started for ${String(r.agentNode)}. It runs on the site's next ticks; read it with: enid run ${String(r.runId)}`,
          r,
        );
        return 0;
      }

      case "run": {
        const r = await api.call("GET", `runs/${encodeURIComponent(need(args[0], "the run id"))}`);
        type Proposal = { intent: string | null; ops: unknown[]; status: string; findings: { level: string; code: string }[] };
        const shown = (t: unknown) => String(t).replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "?");
        const proposals = (r.proposals as Proposal[] | undefined) ?? [];
        const lines = [`Run ${shown(r.runId)}: ${shown(r.status)}${r.dryRun ? " (dry run: nothing was proposed)" : ""}`];
        for (const p of proposals)
          lines.push(
            `- ${shown(p.intent ?? "(no intent)")}: would be ${shown(p.status)}, ${p.ops.length} operation(s)${p.findings.length ? `; ${p.findings.map((f) => `${shown(f.level)} ${shown(f.code)}`).join(", ")}` : ""}`,
          );
        print(lines.join("\n"), r);
        return 0;
      }

      case "approvals": {
        const r = await api.call("GET", `change-sets${q({ status: o.status, limit: o.limit, cursor: o.cursor })}`);
        type Row = {
          id: string;
          intent: string;
          actor: { type: string; id: string };
          tainted: boolean;
          findings: { errors: number; warnings: number };
          changes: string[];
        };
        const items = (r.items as Row[] | undefined) ?? [];
        // Change text is an author's words: control and direction characters could rewrite the
        // terminal (erase the TAINTED line above it), so each is shown as "?".
        const shown = (t: unknown) => String(t).replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "?");
        const lines = items.length ? [] : ["Nothing is waiting."];
        for (const x of items)
          lines.push(
            `${shown(x.id)}  ${shown(x.actor.type)}:${shown(x.actor.id)}${x.tainted ? "  TAINTED (only a person may approve)" : ""}\n    ${shown(x.intent)}\n    ${shown(x.changes.slice(0, 3).join("; "))}${x.changes.length > 3 ? `; and ${x.changes.length - 3} more` : ""}\n    ${x.findings.warnings} warning(s), ${x.findings.errors} error(s)`,
          );
        if (typeof r.next === "string") lines.push(`More: enid approvals --cursor ${r.next}`);
        print(lines.join("\n"), r);
        return 0;
      }

      case "preview": {
        const id = need(args[0], "the change set id");
        const r = await api.call("POST", `change-sets/${encodeURIComponent(id)}/preview`, {});
        if (!o.visual) {
          print(
            `${api.origin}${String(r.url)}\nOpen it in a browser where you are signed in. Version ${String(r.version)} is not published.`,
            r,
          );
          return 0;
        }
        // The visual-regression diff (M3-1): every page, live and at the preview, compared.
        const version = String(r.version);
        let paths = o.paths
          ?.split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (!paths) {
          const routes = (await api.call("GET", `graph/nodes${q({ type: ["route"], version })}`)).nodes as { id: string }[];
          paths = routes
            .map((n) => n.id)
            .filter((n) => n.startsWith("route:/"))
            .map((n) => n.slice("route:".length))
            .sort()
            .slice(0, 20);
        }
        const bad = paths.find((p) => !/^\/(?!\/)[A-Za-z0-9._~\-/]*$/.test(p));
        if (bad !== undefined) throw new Exit(2, `--paths takes same-site paths like /about, separated by commas; "${bad}" is not one.`);
        const failOver = o["fail-over"] === undefined ? null : Number(o["fail-over"]);
        if (failOver !== null && !(failOver >= 0 && failOver <= 100)) throw new Exit(2, "--fail-over takes a percentage from 0 to 100.");
        const out = resolve(io.cwd, o.out ?? join(".enid", "visual", id));
        let pages;
        try {
          pages = await visualDiff({ origin: api.origin, token: api.token, version, paths, out, cwd: io.cwd });
        } catch (e) {
          if (e instanceof VisualError) throw new Exit(1, e.message);
          throw e;
        }
        const width = Math.max(...pages.map((p) => p.path.length), 4);
        print(
          [
            `Change set ${id} at version ${version}, against what visitors see now:`,
            ...pages.map(
              (p) => `  ${p.path.padEnd(width)}  ${p.changed === 0 ? "no change" : `${p.changed}% of pixels changed`}  ${p.diff}`,
            ),
            pages.length ? `Images: ${out}` : "No pages to compare. Pass --paths /a,/b.",
          ].join("\n"),
          { changeSet: id, version, out, pages },
        );
        return failOver !== null && pages.some((p) => p.changed > failOver) ? 1 : 0;
      }

      case "publish": {
        const env = envFlag();
        const r = await api.call(
          "POST",
          `change-sets/${encodeURIComponent(need(args[0], "the change set id"))}/publish`,
          env ? { env } : {},
        );
        print(
          r.status === "published"
            ? `Published: version ${String(r.version)} is live.`
            : `Not published: ${JSON.stringify(r)}${r.status === "awaiting_approval" ? `\nA person approves it at ${approvalPage(r, api.origin)}` : ""}`,
          r,
        );
        return r.status === "published" ? 0 : 1;
      }

      case "rollback": {
        const env = envFlag();
        const r = await api.call("POST", "rollback", { version: need(args[0], "the version"), ...(env ? { env } : {}) });
        print(`Rolled back from ${String(r.from)} to ${String(r.to)} in ${String(r.ms)} ms.`, r);
        return 0;
      }

      case "budget": {
        if (args[0] === "set") {
          const [, scope, period, usd] = args;
          const limitUsd = Number(need(usd, "the limit in USD"));
          if (!Number.isFinite(limitUsd)) throw usage("The limit is a number of dollars, e.g. enid budget set project month 20.");
          const r = await api.call("POST", "budgets", {
            scope: need(scope, "the scope (project, task:<name>, ...)"),
            period: need(period, "the period (day, month, or run)"),
            limitUsd,
          });
          print(`Set the ${period} limit of ${scope} to $${limitUsd}.`, r);
          return 0;
        }
        if (args[0] !== undefined)
          throw usage(`Unknown budget command "${args[0]}". Use enid budget, or enid budget set <scope> <period> <usd>.`);
        const r = await api.call("GET", "budgets");
        const limits = (r.limits as { scope: string; period: string; limitUsd: number }[] | undefined) ?? [];
        const periods =
          (r.periods as { scope: string; period: string; start: string; limitUsd: number; spentUsd: number }[] | undefined) ?? [];
        const lines = limits.length
          ? []
          : ["No limits are set, so nothing that costs money runs. Set one: enid budget set project month <usd>."];
        for (const l of limits) {
          const open = periods.find((p) => p.scope === l.scope && p.period === l.period);
          lines.push(
            `${l.scope.padEnd(28)} ${l.period.padEnd(6)} $${l.limitUsd}${open ? `  spent $${open.spentUsd} since ${open.start}` : ""}`,
          );
        }
        print(lines.join("\n"), r);
        return 0;
      }

      case "runs": {
        if (args[0] === "approve" || args[0] === "cancel") {
          const id = need(args[1], "the run id");
          const r = await api.call("POST", `runs/${encodeURIComponent(id)}/${args[0]}`, {});
          print(args[0] === "approve" ? `Approved run ${id}; it runs on the next tick.` : `Cancelled run ${id}.`, r);
          return 0;
        }
        if (args[0] !== undefined)
          throw usage(`Unknown runs command "${args[0]}". Use enid runs, enid runs approve <id>, or enid runs cancel <id>.`);
        const r = await api.call("GET", `runs${q({ status: o.status, limit: o.limit })}`);
        const runs =
          (r.runs as
            { id: string; task: string; slot: string; status: string; estimateUsd: number | null; costUsd: number }[] | undefined) ?? [];
        const lines = runs.length ? [] : ["No runs."];
        for (const x of runs)
          lines.push(
            `${x.id}  ${x.task.padEnd(24)} ${x.slot}  ${x.status.padEnd(16)} cost $${x.costUsd}${x.estimateUsd === null ? "" : `, estimate $${x.estimateUsd}`}`,
          );
        print(lines.join("\n"), r);
        return 0;
      }

      case "monitor": {
        type Run = {
          source: string;
          at: string;
          passed: number;
          failed: number;
          results: { target: string; ok: boolean; problems: string[] }[];
        };
        const show = (runs: Run[]) => {
          const lines: string[] = runs.length ? [] : ["No monitor runs yet. Run one: enid monitor run."];
          for (const run of runs) {
            lines.push(`${run.source} at ${run.at}: ${run.passed} passed, ${run.failed} failed`);
            for (const r of run.results.filter((x) => !x.ok)) for (const p of r.problems) lines.push(`  ${r.target}: ${p}`);
          }
          return lines.join("\n");
        };
        if (args[0] === "run") {
          const r = await api.call("POST", "checks/run", {});
          const runs = (r.runs as Run[] | undefined) ?? [];
          print(show(runs), r);
          return runs.some((x) => x.failed > 0) ? 1 : 0;
        }
        if (args[0] !== undefined) throw usage(`Unknown monitor command "${args[0]}". Use enid monitor, or enid monitor run.`);
        const r = await api.call("GET", `checks${q({ source: o.source, limit: o.limit })}`);
        print(show((r.runs as Run[] | undefined) ?? []), r);
        return 0;
      }

      case "report": {
        let week = o.week;
        let report: Json | null = null;
        if (!o.preview) {
          if (!week) {
            const list = await api.call("GET", "reports?limit=1");
            week = ((list.reports as { week: string }[] | undefined) ?? [])[0]?.week;
          }
          if (week) report = await api.call("GET", `reports/${encodeURIComponent(week)}`).catch(() => null);
        }
        report ??= await api.call("GET", `reports/preview${q({ week })}`);
        print(reportMarkdown(report as unknown as WeeklyReport), report);
        return 0;
      }

      case "metrics": {
        const r = await api.call("GET", `actions/metrics${q({ hours: o.hours })}`);
        const actions =
          (r.actions as
            { action: string; calls: number; errors: number; errorRate: number; p95Ms: number | null; costUsd: number }[] | undefined) ??
          [];
        const lines = actions.length ? [] : [`No action calls in the last ${String(r.hours)} hours.`];
        for (const a of actions)
          lines.push(
            `${a.action.padEnd(28)} ${String(a.calls).padStart(7)} calls  ${(a.errorRate * 100).toFixed(1).padStart(5)}% errors  p95 ${a.p95Ms === null ? "-" : a.p95Ms === Infinity || a.p95Ms === null ? ">30000" : a.p95Ms} ms  $${a.costUsd}`,
          );
        print(lines.join("\n"), r);
        return 0;
      }

      case "agents": {
        if (args[0] !== undefined) throw usage(`Unknown agents command "${args[0]}". Use enid agents.`);
        const r = await api.call("GET", "agents");
        type Listing = { node: string; agent: string; autonomy: string; grants: string[]; runs: string[]; status: string; note: string };
        const agents = (r.agents as Listing[] | undefined) ?? [];
        const checks = (r.checks as { name: string; schedule: string }[] | undefined) ?? [];
        const lines: string[] = agents.length
          ? []
          : ["No agent is installed. Installing one is a change set an owner approves (see Agents in the docs)."];
        for (const a of agents) {
          lines.push(`${a.agent}  ${a.status}  ${a.autonomy}  (${a.node})`);
          lines.push(`  granted: ${a.grants.length ? a.grants.join(", ") : "nothing"}`);
          if (a.runs.length) lines.push(`  runs: ${a.runs.join("; ")}`);
          lines.push(`  ${a.note}`);
        }
        lines.push(
          "",
          r.model ? "A model is configured." : "No model key is set: what needs no model still runs, and nothing spends tokens.",
        );
        lines.push(`Always on, with no model: ${checks.map((c) => `${c.name} (${c.schedule})`).join(", ")}.`);
        print(lines.join("\n"), r);
        return 0;
      }

      case "stop-agents":
      case "resume-agents": {
        const r = await api.call("POST", "agents/stop", { stopped: command === "stop-agents" });
        print(
          `${r.stopped ? "Agents stopped: every run ends at its next step, and none starts" : "Agents may run again"}${r.changed ? "." : " (no change)."}`,
          r,
        );
        return 0;
      }

      case "freeze":
      case "unfreeze": {
        const r = await api.call("POST", "freeze", { frozen: command === "freeze" });
        print(`${r.frozen ? "Frozen: every write is refused" : "Unfrozen: writes are allowed"}${r.changed ? "." : " (no change)."}`, r);
        return 0;
      }

      default:
        throw usage(`Unknown command "${command}".`);
    }
  } catch (e) {
    if (e instanceof Exit || e instanceof CloudExit) {
      io.err(e.message);
      return e.code;
    }
    if (e instanceof SnapshotError || e instanceof GenerateError || e instanceof InitError) {
      io.err(e.message);
      return 2;
    }
    io.err(`Unexpected error: ${(e as Error).message}`);
    return 1;
  }

  /**
   * A change set's outcome; non-zero unless it is approved or done. `asked` is the id the command
   * acted on, for answers that carry none (reject answers {status} only).
   */
  function report(origin: string, answer: Json, asked?: string): number {
    const id = typeof answer.id === "string" && answer.id ? answer.id : asked;
    const r: Json = id === undefined ? answer : { ...answer, id };
    const findings = (r.findings as { message: string }[] | undefined) ?? [];
    const lines = [
      `Change set${id ? ` ${id}` : ""}: ${String(r.status)}${r.status !== "approved" && r.reason && r.reason !== r.status ? ` (${String(r.reason)})` : ""}`,
    ];
    for (const f of findings) lines.push(`  ${f.message}`);
    if (r.status === "approved")
      lines.push(id ? `Next: enid preview ${id}, then enid publish ${id}.` : "Next: enid preview <id>, then enid publish <id>.");
    if (r.status === "awaiting_approval")
      lines.push(
        r.reason === "step_up_to_publish"
          ? `Nothing is live yet. An owner or admin who signed in recently approves it at ${approvalPage(r, origin)}. A token cannot.`
          : `Someone who may publish it, signed in, must approve it at ${approvalPage(r, origin)}. A token cannot.`,
      );
    print(lines.join("\n"), r);
    return r.status === "invalid" || r.status === "conflict" ? 1 : 0;
  }
}
