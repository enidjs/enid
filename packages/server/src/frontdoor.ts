/**
 * The front door, read tier (BUILD_PLAN M3-13; acceptance A3.6): what an outside agent reads.
 *
 * - llms.txt, every indexed page as Markdown (/<path>.md), the agent card, and the AI catalog,
 *   built from the published version and kept in memory per version (versions never change).
 * - ask: a question answered by lexical retrieval over the published pages and approved facts,
 *   quoted with its sources, or not answered. Deterministic: no model, no tokens (rule 11).
 * - An ask tool for the public MCP endpoint.
 * - A per-address rate limit (ask 30 a minute, public MCP 60 a minute) with Retry-After.
 * - Every hit recorded as a visit: surface, tier, whether it was answered, and the question
 *   redacted (no email address, phone number, or long number) and cut to 200 characters. The
 *   caller's address is never stored.
 *
 * Page text is untrusted content (rule 9). It is returned as data, quoted; nothing here puts it in
 * an instruction position.
 */
import {
  agentCard,
  aiCatalog,
  ask as answer,
  buildAskIndex,
  llmsTxt,
  passagesOf,
  pathOfMarkdown,
  redactQuestion,
  siteForAgents,
  type AgentVisit,
  type AskAnswer,
  type AskIndex,
  type GraphScanner,
  type Id,
  type NodeType,
  type PageForAgents,
  type SiteIdentity,
  type StorageAdapter,
  type VersionId,
  type VisitStore,
  type VisitSurface,
} from "@enidjs/core";
import type { Environment } from "./changesets";
import type { McpTool } from "./mcp";

const TYPES: readonly NodeType[] = ["route", "page", "fact", "form", "tool", "component"];
const MAX_QUESTION = 500;
const CACHED_VERSIONS = 4;

export interface Admission {
  ok: boolean;
  /** Seconds until the window opens again, when refused. */
  retryAfter: number;
}

/**
 * Fixed windows per key, in this process's memory, that say when a refused key may try again.
 * Bounded: past maxKeys (default 50,000) keys, expired windows are dropped, and if that is not
 * enough the oldest keys go too, down to nine tenths of the bound, so a flood of made-up keys can
 * neither grow memory without limit nor make every hit walk the whole map.
 */
export function windowLimiter(options: { limit: number; windowMs?: number; now?: () => number; maxKeys?: number }) {
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  const maxKeys = options.maxKeys ?? 50_000;
  const windows = new Map<string, { start: number; count: number }>();
  return {
    hit(key: string): Admission {
      const t = now();
      if (windows.size >= maxKeys && !windows.has(key)) {
        for (const [k, w] of windows) if (t - w.start >= windowMs) windows.delete(k);
        // Down to nine tenths whatever expired, so the next tenth of new keys walks nothing.
        const keep = Math.floor(maxKeys * 0.9);
        if (windows.size > keep) {
          let excess = windows.size - keep;
          for (const k of windows.keys()) {
            if (excess-- <= 0) break;
            windows.delete(k);
          }
        }
      }
      const w = windows.get(key);
      if (!w || t - w.start >= windowMs) {
        windows.set(key, { start: t, count: 1 });
        return { ok: true, retryAfter: 0 };
      }
      w.count++;
      return w.count <= options.limit
        ? { ok: true, retryAfter: 0 }
        : { ok: false, retryAfter: Math.max(1, Math.ceil((w.start + windowMs - t) / 1000)) };
    },
  };
}

/** A window that ended with refused attempts nobody audited one by one: written once, as one row. */
export interface UnauditedRefusals {
  count: number;
  /** When the window began (ms since the epoch); it lasted windowMs. */
  since: number;
}

/**
 * How many refusals at an unauthenticated door get their own audit row (audit_log is append-only,
 * and hosted sites share its database). Per fixed window, in this process's memory:
 * - the first `limit` refusals that may be audited are (the first refusal in a window always is);
 * - past that, and for every refusal the caller never audits one by one (a rate-limited attempt),
 *   only a count, handed back once for one summary row: to `onWindowEnd` when the window closes (a
 *   timer that never keeps the process alive), or else by `attempt()` when the next window opens,
 *   whichever comes first.
 * So a flood of any size writes at most limit + 1 rows a window, however many requests or addresses,
 * and every refusal is counted exactly once. A count still pending when the process stops is lost.
 */
export function refusalAudits(options: {
  limit: number;
  windowMs?: number;
  now?: () => number;
  /** Writes a window's summary row when the window closes. Without it, only attempt() hands it back. */
  onWindowEnd?: (ended: UnauditedRefusals) => void | Promise<void>;
  /** Runs fn after ms (default: an unref'd setTimeout). For tests. */
  schedule?: (fn: () => void, ms: number) => void;
}) {
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  const schedule =
    options.schedule ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      (timer as { unref?: () => void }).unref?.();
    });
  let start = Number.NEGATIVE_INFINITY;
  let audited = 0;
  let unaudited = 0;
  /** Which window a pending timer belongs to; a timer for a window already handed back does nothing. */
  let window = 0;
  let scheduled = false;
  /** The window's count, once: it is zero afterwards, so neither path can hand it back twice. */
  const take = (): UnauditedRefusals | null => {
    if (unaudited === 0) return null;
    const ended = { count: unaudited, since: start };
    unaudited = 0;
    return ended;
  };
  const flushLater = () => {
    if (!options.onWindowEnd || scheduled) return;
    scheduled = true;
    const mine = window;
    schedule(
      () => {
        if (mine !== window) return; // attempt() already opened the next window and handed this one back
        scheduled = false;
        const ended = take();
        if (!ended) return;
        void Promise.resolve()
          .then(() => options.onWindowEnd?.(ended))
          .catch((e: unknown) =>
            console.error(`enid: could not audit ${ended.count} refusals: ${e instanceof Error ? e.message : String(e)}`),
          );
      },
      Math.max(0, start + windowMs - now()),
    );
  };
  return {
    /** Call first on every attempt: the window that just ended, if it left refusals unaudited and no timer wrote them, once. */
    attempt(): UnauditedRefusals | null {
      const t = now();
      if (t - start < windowMs) return null;
      const ended = take();
      start = t;
      audited = 0;
      window++;
      scheduled = false;
      return ended;
    },
    /** A refusal: true when it gets its own row; false when it is only counted. */
    refusal(auditable: boolean): boolean {
      if (auditable && audited < options.limit) {
        audited++;
        return true;
      }
      unaudited++;
      flushLater();
      return false;
    },
  };
}

export interface FrontDoorDeps {
  projectId: Id;
  storage: StorageAdapter & GraphScanner;
  env: Environment;
  /** The site's public origin, e.g. https://example.com. */
  base: () => string | Promise<string>;
  /** The site's name and description; by default the home page's title and description. */
  identity?: { name?: string; description?: string };
  /** Actions exposed to anonymous callers, listed on the agent card. */
  publicActions?: () => readonly { id: string; description: string }[];
  /** Whether the site has keys of its own (M4-8): the agent card then says where to read them. */
  signs?: () => Promise<boolean>;
  /** Where visits go. Without it, nothing is recorded. */
  visits?: Pick<VisitStore, "recordVisit">;
  /** Requests per address per minute. Default ask 30, mcp 60. */
  limits?: { ask?: number; mcp?: number };
  now?: () => number;
}

interface Built {
  version: VersionId;
  pages: PageForAgents[];
  byPath: Map<string, PageForAgents>;
  index: AskIndex;
}

export function frontDoor(deps: FrontDoorDeps) {
  const built = new Map<string, Promise<Built>>();
  const limiters = {
    ask: windowLimiter({ limit: deps.limits?.ask ?? 30, ...(deps.now ? { now: deps.now } : {}) }),
    mcp: windowLimiter({ limit: deps.limits?.mcp ?? 60, ...(deps.now ? { now: deps.now } : {}) }),
  };

  /** The published version's pages and index, built once per version. Null when nothing is published. */
  async function current(): Promise<Built | null> {
    const version = await deps.storage.getPublishedVersion(deps.projectId, deps.env);
    if (!version) return null;
    let b = built.get(version);
    if (!b) {
      b = (async () => {
        const nodes = await deps.storage.listNodes(deps.projectId, version, TYPES);
        const pages = siteForAgents(nodes);
        return { version, pages, byPath: new Map(pages.map((p) => [p.path, p])), index: buildAskIndex(passagesOf(pages, nodes)) };
      })();
      built.set(version, b);
      b.catch(() => built.delete(version));
      while (built.size > CACHED_VERSIONS) built.delete(built.keys().next().value as string);
    }
    return b;
  }

  async function identity(b: Built | null): Promise<SiteIdentity> {
    const home = b?.byPath.get("/");
    const base = (await deps.base()).replace(/\/+$/, "");
    return {
      name: deps.identity?.name ?? home?.title ?? new URL(base).hostname,
      description: deps.identity?.description ?? home?.description ?? "",
      base,
    };
  }

  const keysTold = windowLimiter({ limit: 1, ...(deps.now ? { now: deps.now } : {}) });
  /** Whether the card may point to the site's keys. A failure leaves them out, and is logged once a minute at most: anyone can ask for the card. */
  async function signsNow(): Promise<boolean> {
    try {
      return (await deps.signs?.()) === true;
    } catch (e) {
      if (keysTold.hit("*").ok)
        console.error(
          `enid: the agent card leaves out the site's keys, which could not be read: ${e instanceof Error ? e.message : String(e)}`,
        );
      return false;
    }
  }

  /** Records a visit; a failure to record never fails the request. */
  async function record(visit: AgentVisit): Promise<void> {
    if (!deps.visits) return;
    try {
      await deps.visits.recordVisit(deps.projectId, visit);
    } catch (e) {
      console.error(`enid: could not record a front-door visit: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const visit = (surface: VisitSurface, rest: Partial<AgentVisit> = {}): AgentVisit => ({
    tier: "anonymous",
    caller: null,
    surface,
    question: null,
    answered: null,
    usedModel: false,
    ...rest,
  });

  async function ask(question: string): Promise<{ version: VersionId | null; answer: AskAnswer }> {
    const q = question.slice(0, MAX_QUESTION);
    const b = await current();
    const a: AskAnswer = b
      ? answer(b.index, q, (await identity(b)).base)
      : { answered: false, answer: "Nothing is published on this site yet.", sources: [], related: [], usedModel: false };
    await record(visit("ask", { question: redactQuestion(q) || null, answered: a.answered }));
    return { version: b?.version ?? null, answer: a };
  }

  return {
    /** Counts one request from an address to a limited surface. */
    admit(surface: "ask" | "mcp", address: string): Admission {
      return limiters[surface].hit(address);
    },
    /** The published version id, for ETags; null when nothing is published. */
    async version(): Promise<VersionId | null> {
      return (await current())?.version ?? null;
    },
    async llmsTxt(): Promise<{ version: VersionId; text: string } | null> {
      const b = await current();
      await record(visit("catalog"));
      return b ? { version: b.version, text: llmsTxt(await identity(b), b.pages) } : null;
    },
    /** A page as Markdown, by its Markdown address ("/about.md"); null when there is none. */
    async markdown(mdPath: string): Promise<{ version: VersionId; text: string } | null> {
      const path = pathOfMarkdown(mdPath);
      const b = await current();
      await record(visit("markdown"));
      const page = path && b ? b.byPath.get(path) : undefined;
      return page && b ? { version: b.version, text: page.markdown } : null;
    },
    async agentCard() {
      const b = await current();
      await record(visit("catalog"));
      const signs = await signsNow();
      // The card changes when the site gets its keys, so its version (the ETag) does too.
      const version = b ? (signs ? `${b.version}-keys` : b.version) : null;
      return { version, card: agentCard(await identity(b), deps.publicActions?.() ?? [], { signs }) };
    },
    async aiCatalog() {
      const b = await current();
      await record(visit("catalog"));
      return { version: b?.version ?? null, catalog: aiCatalog(await identity(b)) };
    },
    ask,
    /** Records one call to the public MCP endpoint. */
    mcpHit: () => record(visit("mcp")),
    /** The ask tool for the public MCP endpoint. */
    askTool(): McpTool {
      return {
        name: "ask",
        title: "Ask the site",
        description:
          "Ask a question about this site. The answer is a passage quoted from its published pages, with the page it came from; when the pages do not answer it, answered is false.",
        inputSchema: {
          type: "object",
          properties: { question: { type: "string", minLength: 1, maxLength: MAX_QUESTION } },
          required: ["question"],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        async call(args) {
          const q = typeof args.question === "string" ? args.question.trim() : "";
          if (!q || q.length > MAX_QUESTION || Object.keys(args).some((k) => k !== "question"))
            return { content: [{ type: "text", text: `Send {"question": "..."} with 1 to ${MAX_QUESTION} characters.` }], isError: true };
          const { answer: a } = await ask(q);
          const structured = { ...a } as unknown as Record<string, unknown>;
          return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
        },
      };
    },
  };
}

export type FrontDoor = ReturnType<typeof frontDoor>;
