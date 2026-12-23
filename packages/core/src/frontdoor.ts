/**
 * The front door, read tier (BUILD_PLAN M3-13; SPEC §11.1, §11.6; threats T-24, T-25). Pure code:
 * what an outside agent can read of a published version, and how its questions are answered.
 *
 * - Every page has a Markdown version, built from its component tree (text, headings, links,
 *   images, rich text, approved facts; forms and calculators named, not reproduced).
 * - /llms.txt lists the pages with their Markdown versions; the agent card and the AI catalog
 *   say what the site offers agents (the ask skill, the public MCP server).
 * - The ask endpoint answers by lexical retrieval over the published pages and approved facts
 *   (BM25 with field weights and light stemming): it quotes the best passage verbatim, with its
 *   page as the source, or says it does not know. No model, no tokens, deterministic.
 * - Only published content and approved facts are read. Drafts, retired facts, records, and
 *   anything personal never are: none of it is in a published page's tree.
 */
import { isParamRoute } from "./app-pages";
import type { FactData } from "./facts";
import type { RichTextDoc } from "./richtext";
import { bindProps } from "./composites";

type Node = { id: string; type: string; data: unknown };
type Inst = { id?: string; component?: string; props?: Record<string, unknown>; slots?: Record<string, Inst[]> };

/* ------------------------------------------------------------------------------------------ */
/* Markdown                                                                                   */
/* ------------------------------------------------------------------------------------------ */

/** Site text in Markdown, as text: no HTML tags, and no line break that would start a block. */
const md = (s: string) => s.replace(/[<>]/g, (c) => (c === "<" ? "&lt;" : "&gt;")).replace(/\r/g, "");
const inlineMd = (s: string) => md(s).replace(/\s*\n\s*/g, " ");

function richInline(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((run) => {
      const r = run as { type: string; text?: string; marks?: { type: string; href?: string }[] };
      if (r.type === "break") return "  \n";
      let t = inlineMd(r.text ?? "");
      for (const m of r.marks ?? []) {
        if (m.type === "bold") t = `**${t}**`;
        else if (m.type === "italic") t = `*${t}*`;
        else if (m.type === "code") t = `\`${t}\``;
        else if (m.type === "link" && m.href) t = `[${t}](${m.href})`;
      }
      return t;
    })
    .join("");
}

function richBlocks(blocks: unknown, prefix = ""): string[] {
  if (!Array.isArray(blocks)) return [];
  const out: string[] = [];
  for (const block of blocks) {
    const b = block as { type: string; level?: number; ordered?: boolean; content?: unknown; items?: unknown[] };
    if (b.type === "paragraph") out.push(prefix + richInline(b.content));
    else if (b.type === "heading") out.push(`${"#".repeat(b.level ?? 2)} ${richInline(b.content)}`);
    else if (b.type === "quote") out.push(...richBlocks(b.content, `${prefix}> `));
    else if (b.type === "list") {
      const items = (b.content ?? b.items) as { content?: unknown }[] | undefined;
      (items ?? []).forEach((item, i) => {
        const text = richBlocks(item.content).join(" ");
        out.push(`${prefix}${b.ordered ? `${i + 1}.` : "-"} ${text}`);
      });
    }
  }
  return out;
}

export interface MarkdownContext {
  /** Approved facts by key (fact@1 names a fact by key); others are left out. */
  facts: ReadonlyMap<string, FactData>;
  /** Titles of forms and calculators, by node id, to name them. */
  titles: ReadonlyMap<string, string>;
  /** The version's composites by ref ("marketing.price@1"), read as their trees (M3-14). */
  composites?: ReadonlyMap<string, { root: Inst[]; defaults: Record<string, unknown> }>;
}

/** A composite instance as its tree: bindings filled (defaults first), outlets replaced by the instance's children. */
function expandComposite(inst: Inst, c: { root: Inst[]; defaults: Record<string, unknown> }): Inst[] {
  const values = { ...c.defaults, ...(inst.props ?? {}) };
  const map = (list: readonly Inst[]): Inst[] =>
    list.flatMap((node) => {
      if (node.component === "outlet@1") return inst.slots?.[String(node.props?.slot ?? "")] ?? [];
      const slots = node.slots ? Object.fromEntries(Object.entries(node.slots).map(([k, v]) => [k, map(v ?? [])])) : undefined;
      return [{ ...node, props: bindProps(node.props ?? {}, values), ...(slots ? { slots } : {}) }];
    });
  return map(c.root);
}

const STRING_PROPS = ["text", "label", "title", "heading", "body", "description", "caption"];

function instanceLines(inst: Inst, ctx: MarkdownContext, out: string[], depth = 0): void {
  if (depth > 64 || !inst || typeof inst !== "object") return;
  const composite = inst.component ? ctx.composites?.get(inst.component) : undefined;
  if (composite) {
    for (const child of expandComposite(inst, composite)) instanceLines(child, ctx, out, depth + 1);
    return;
  }
  const name = (inst.component ?? "").split("@")[0] ?? "";
  const p = inst.props ?? {};
  const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string).trim() : "");
  switch (name) {
    case "text": {
      const t = str("text");
      const level = /^h([1-6])$/.exec(String(p.as ?? ""))?.[1];
      if (t) out.push(level ? `${"#".repeat(Number(level))} ${inlineMd(t)}` : md(t));
      break;
    }
    case "image":
      if (str("alt")) out.push(`![${inlineMd(str("alt"))}](${str("src")})`);
      break;
    case "link":
      if (str("href")) out.push(`[${inlineMd(str("text") || str("href"))}](${str("href")})`);
      break;
    case "button":
      if (str("label")) out.push(str("href") ? `[${inlineMd(str("label"))}](${str("href")})` : inlineMd(str("label")));
      break;
    case "richtext":
      out.push(...richBlocks((p.doc as RichTextDoc | undefined)?.content));
      break;
    case "disclosure":
      // The summary (an FAQ's question) heads what it opens, so the ask index reads each as a
      // passage of its own, as it did when the starter's questions were h3 text.
      if (str("summary")) out.push(`### ${inlineMd(str("summary"))}`);
      break;
    case "fact": {
      const f = ctx.facts.get(str("fact"));
      if (f) out.push(md(f.statement) + (f.source ? ` (source: [${inlineMd(f.source.title ?? f.source.url)}](${f.source.url}))` : ""));
      break;
    }
    case "form":
      out.push(`Form on this page: ${inlineMd(ctx.titles.get(str("form")) ?? "a form")}.`);
      break;
    case "calculator":
      out.push(`Calculator on this page: ${inlineMd(ctx.titles.get(str("tool")) ?? "a calculator")}.`);
      break;
    default:
      // A box, stack, grid, or a composite: its own text props, then its children.
      for (const k of STRING_PROPS) if (str(k)) out.push(md(str(k)));
  }
  for (const children of Object.values(inst.slots ?? {})) for (const child of children ?? []) instanceLines(child, ctx, out, depth + 1);
}

export interface PageForAgents {
  path: string;
  title: string;
  description: string;
  markdown: string;
}

/** A page as Markdown: its title, its description, then its content in order. */
/** Slots that hold the site's chrome rather than a page's own content. */
const CHROME_SLOTS = new Set(["header", "footer"]);

export function pageMarkdown(path: string, data: Record<string, unknown>, ctx: MarkdownContext): PageForAgents {
  const seo = (data.seo ?? {}) as { title?: string; description?: string };
  const title = (seo.title ?? (typeof data.title === "string" ? data.title : "") ?? "").trim() || path;
  const description = (seo.description ?? (typeof data.description === "string" ? data.description : "")).trim();
  const lines: string[] = [];
  const slots = (data.slots ?? {}) as Record<string, Inst[]>;
  // The header and footer are the site's chrome, the same on every page: a page's content is the rest.
  for (const [slot, children] of Object.entries(slots)) {
    if (CHROME_SLOTS.has(slot)) continue;
    for (const child of children ?? []) instanceLines(child, ctx, lines);
  }
  const body = lines.map((l) => l.trim()).filter(Boolean);
  const head = [`# ${inlineMd(title)}`, ...(description ? ["", inlineMd(description)] : [])];
  return { path, title, description, markdown: `${[...head, "", ...body.flatMap((l) => [l, ""])].join("\n").trimEnd()}\n` };
}

/** The Markdown address of a page: "/" is /index.md, "/about" is /about.md. */
export const markdownPath = (path: string) => (path === "/" ? "/index.md" : `${path}.md`);

/** The page path a Markdown address names, or null. */
export function pathOfMarkdown(mdPath: string): string | null {
  if (!mdPath.endsWith(".md")) return null;
  const base = mdPath.slice(0, -3);
  return base === "/index" ? "/" : base || null;
}

/** Every indexed page of a version, as Markdown, keyed by path. */
export function siteForAgents(nodes: readonly Node[]): PageForAgents[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const facts = new Map<string, FactData>();
  const titles = new Map<string, string>();
  const composites = new Map<string, { root: Inst[]; defaults: Record<string, unknown> }>();
  for (const n of nodes) {
    if (n.type === "component") {
      const d = n.data as { name?: unknown; version?: unknown; props?: Record<string, { default?: unknown }>; slots?: { root?: Inst[] } };
      if (typeof d.name === "string" && typeof d.version === "number" && Array.isArray(d.slots?.root))
        composites.set(`${d.name}@${d.version}`, {
          root: d.slots.root,
          defaults: Object.fromEntries(
            Object.entries(d.props ?? {}).flatMap(([k, spec]) => (spec?.default === undefined ? [] : [[k, spec.default]])),
          ),
        });
    }
    if (n.type === "fact" && (n.data as FactData).status === "approved") facts.set((n.data as FactData).key, n.data as FactData);
    if ((n.type === "form" || n.type === "tool") && typeof (n.data as { title?: unknown }).title === "string")
      titles.set(n.id, (n.data as { title: string }).title);
  }
  const out: PageForAgents[] = [];
  for (const r of nodes.filter((n) => n.type === "route").sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const page = byId.get((r.data as { page?: string }).page ?? "");
    if (!page || page.type !== "page") continue;
    const data = page.data as Record<string, unknown>;
    if (data.noindex === true) continue;
    if (isParamRoute(r.id.slice("route:".length))) continue; // a pattern for visitors' records, not a page (Track A2)
    out.push(pageMarkdown(r.id.slice("route:".length) || "/", data, { facts, titles, composites }));
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Ask                                                                                        */
/* ------------------------------------------------------------------------------------------ */

const STOP = new Set(
  "a an and are as at be by can could do does for from had has have how i if in is it its me my no not of on or our should so than that the their them then there these they this to us was we were what when where which who whom why will with would you your about any also".split(
    " ",
  ),
);

/**
 * A word's family: serve, serves, served, serving -> serv; price, prices, priced, pricing -> pric;
 * box, boxes -> box; class, classes -> class; city, cities -> city. Words of four letters or fewer
 * are kept as they are.
 */
function stem(w: string): string {
  if (w.length <= 4) return w;
  let s = w;
  if (/(ss|x|z|ch|sh)es$/.test(s)) s = s.slice(0, -2);
  else if (/ie[sd]$/.test(s)) s = `${s.slice(0, -3)}y`;
  else if (/(ings|ing|ed|ly)$/.test(s)) s = s.replace(/(ings|ing|ed|ly)$/, "");
  else if (/[^s]s$/.test(s)) s = s.slice(0, -1);
  return s.length > 3 ? s.replace(/e$/, "") : s;
}

/** Lowercase words with stop words dropped and common endings trimmed. */
export function terms(text: string): string[] {
  // A Markdown link or image counts by its text, not its address.
  return (
    text
      .replace(/\]\([^)\s]*\)/g, "] ")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .filter((w) => !STOP.has(w))
    .map(stem);
}

export interface Passage {
  /** The page path, or "/" for a fact not shown on any page. */
  path: string;
  title: string;
  heading: string;
  text: string;
  /** For a fact: its own source. */
  source?: { url: string; title?: string };
}

/** Pages split into passages at their headings, and approved facts as passages of their own. */
export function passagesOf(pages: readonly PageForAgents[], nodes: readonly Node[]): Passage[] {
  const out: Passage[] = [];
  for (const page of pages) {
    let heading = page.title;
    let buf: string[] = [];
    const flush = () => {
      const text = buf.join(" ").replace(/\s+/g, " ").trim();
      if (text) out.push({ path: page.path, title: page.title, heading, text });
      buf = [];
    };
    for (const line of page.markdown.split("\n").slice(1)) {
      const h = /^#{1,6}\s+(.*)$/.exec(line);
      if (h) {
        flush();
        heading = h[1] as string;
      } else if (line.trim()) buf.push(line.trim());
    }
    flush();
  }
  for (const n of nodes) {
    if (n.type !== "fact") continue;
    const f = n.data as FactData;
    if (f.status !== "approved") continue;
    const shownOn = pages.find((p) => p.markdown.includes(md(f.statement)));
    out.push({
      path: shownOn?.path ?? "/",
      title: shownOn?.title ?? "Facts",
      heading: f.key,
      text: f.statement,
      ...(f.source ? { source: f.source } : {}),
    });
  }
  return out;
}

export interface AskIndex {
  passages: Passage[];
  /** Terms per passage (heading terms count twice). */
  docs: string[][];
  df: Map<string, number>;
  avgLength: number;
}

export function buildAskIndex(passages: Passage[]): AskIndex {
  const docs = passages.map((p) => [...terms(p.heading), ...terms(p.heading), ...terms(p.title), ...terms(p.text)]);
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  return { passages, docs, df, avgLength: docs.reduce((n, d) => n + d.length, 0) / Math.max(1, docs.length) };
}

export interface AskAnswer {
  answered: boolean;
  /** The best passage, quoted (at most about 600 characters), or a sentence saying nothing was found. */
  answer: string;
  /** Where the answer comes from: the page, and a fact's own source. */
  sources: { url: string; title: string }[];
  /** The next best passages, for an agent to read further. */
  related: { url: string; title: string }[];
  usedModel: false;
}

const NOT_FOUND = "The site does not say. Try other words, or read /llms.txt for what it covers.";

/** Answers a question from the index, deterministically. `base` is the site's origin, for absolute URLs. */
export function ask(index: AskIndex, question: string, base: string): AskAnswer {
  const q = [...new Set(terms(question))];
  const empty: AskAnswer = { answered: false, answer: NOT_FOUND, sources: [], related: [], usedModel: false };
  if (!q.length || !index.passages.length) return empty;
  const n = index.passages.length;
  const k1 = 1.2;
  const b = 0.75;
  const scored = index.docs
    .map((doc, i) => {
      let score = 0;
      let matched = 0;
      for (const t of q) {
        const tf = doc.filter((x) => x === t).length;
        if (!tf) continue;
        matched++;
        const df = index.df.get(t) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / index.avgLength));
      }
      return { i, score, coverage: matched / q.length };
    })
    .filter((s) => s.score > 0)
    // Weighted by coverage: a passage holding more of the question's words beats a shorter one holding
    // fewer (a page's one-line description, say), though length still discounts each word.
    .sort((x, y) => y.score * y.coverage - x.score * x.coverage || y.coverage - x.coverage);
  const best = scored[0];
  // Confident enough: most of the question's words are in the passage, or a strong match.
  if (!best || (best.coverage < 0.5 && !(best.coverage >= 0.34 && best.score >= 2))) return empty;
  const passage = index.passages[best.i] as Passage;
  const url = (p: Passage) => `${base}${p.path === "/" ? "/" : p.path}`;
  const sentences = passage.text.match(/[^.!?]+[.!?]*/g) ?? [passage.text];
  let answer = passage.text;
  if (answer.length > 600) {
    const ranked = sentences
      .map((s, i) => ({ s, i, hits: q.filter((t) => terms(s).includes(t)).length }))
      .sort((x, y) => y.hits - x.hits || x.i - y.i);
    answer = ranked
      .slice(0, 3)
      .sort((x, y) => x.i - y.i)
      .map((x) => x.s.trim())
      .join(" ")
      .slice(0, 600);
  }
  const sources = [
    { url: url(passage), title: passage.heading === passage.title ? passage.title : `${passage.title}: ${passage.heading}` },
  ];
  if (passage.source) sources.push({ url: passage.source.url, title: passage.source.title ?? passage.source.url });
  const related = [...new Map(scored.slice(1, 6).map((s) => [index.passages[s.i]?.path, s])).values()]
    .map((s) => index.passages[s.i] as Passage)
    .filter((p) => p.path !== passage.path)
    .slice(0, 3)
    .map((p) => ({ url: url(p), title: p.title }));
  return { answered: true, answer, sources, related, usedModel: false };
}

/* ------------------------------------------------------------------------------------------ */
/* Artifacts                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface SiteIdentity {
  name: string;
  description: string;
  /** The site's origin, e.g. https://example.com. */
  base: string;
}

/** /llms.txt: what the site is, its pages with their Markdown versions, and how to ask. */
export function llmsTxt(site: SiteIdentity, pages: readonly PageForAgents[]): string {
  const lines = [`# ${inlineMd(site.name)}`, ""];
  if (site.description) lines.push(`> ${inlineMd(site.description)}`, "");
  lines.push("## Pages", "");
  for (const p of pages)
    lines.push(`- [${inlineMd(p.title)}](${site.base}${markdownPath(p.path)})${p.description ? `: ${inlineMd(p.description)}` : ""}`);
  lines.push(
    "",
    "## Ask",
    "",
    `- [Ask a question](${site.base}/_enid/ask?q=your+question): answers quoted from these pages, with sources`,
    `- [MCP server](${site.base}/_enid/mcp/public): the ask tool and the site's public actions`,
    "",
  );
  return lines.join("\n");
}

/** Names the agent card's extension that says where the site's public keys are (M4-8). */
export const SITE_KEYS_EXTENSION = "https://enidjs.org/extensions/site-keys/v1";

/**
 * The agent card (A2A 1.x shape): the skills the site offers; delegation over /_enid/a2a comes
 * later. With `signs`, the site has keys of its own (M4-8), and the card says where to read them.
 */
export function agentCard(site: SiteIdentity, actions: readonly { id: string; description: string }[], options: { signs?: boolean } = {}) {
  return {
    protocolVersion: "1.0",
    name: site.name,
    description: site.description || `The ${site.name} website.`,
    url: `${site.base}/_enid/mcp/public`,
    version: "1",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      ...(options.signs
        ? {
            extensions: [
              {
                uri: SITE_KEYS_EXTENSION,
                description: "This site signs its requests to other sites (RFC 9421, Ed25519). Its public keys are at jwksUrl.",
                required: false,
                params: { jwksUrl: `${site.base}/_enid/jwks.json` },
              },
            ],
          }
        : {}),
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills: [
      {
        id: "ask",
        name: "Ask the site",
        description: "Answers a question with a passage quoted from the site's published pages, and its source.",
        tags: ["question-answering", "website"],
        examples: ["What are your opening hours?"],
      },
      ...actions.map((a) => ({ id: `action.${a.id}`, name: a.id, description: a.description, tags: ["action"] })),
    ],
    additionalInterfaces: [
      { url: `${site.base}/_enid/mcp/public`, transport: "mcp" },
      { url: `${site.base}/_enid/ask`, transport: "http+json" },
    ],
  };
}

/** The AI catalog (ARD draft): where an agent finds this site's card, MCP server, and llms.txt. */
export function aiCatalog(site: SiteIdentity) {
  return {
    version: "0.1",
    name: site.name,
    description: site.description,
    agents: [{ name: site.name, card: `${site.base}/.well-known/agent-card.json` }],
    mcpServers: [{ name: `${site.name} (public)`, url: `${site.base}/_enid/mcp/public`, auth: "none" }],
    llmsTxt: `${site.base}/llms.txt`,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Visits                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export const VISIT_SURFACES = ["ask", "mcp", "a2a", "catalog", "markdown"] as const;
export type VisitSurface = (typeof VISIT_SURFACES)[number];

export interface AgentVisit {
  tier: "anonymous" | "identified" | "linked";
  caller: string | null;
  surface: VisitSurface;
  /** Redacted and cut to 200 characters (redactQuestion). */
  question: string | null;
  answered: boolean | null;
  usedModel: boolean;
}

export interface VisitStats {
  total: number;
  answered: number;
  usedModel: number;
  bySurface: Record<string, number>;
  /** Questions not answered, most frequent first: the gaps to fill. */
  unanswered: { question: string; count: number }[];
}

export interface VisitStore {
  recordVisit(projectId: string, visit: AgentVisit): Promise<void>;
  visitStats(projectId: string, from: Date, to: Date): Promise<VisitStats>;
}

/** A question as stored: email addresses, phone numbers, and long digit runs replaced; at most 200 characters. */
export function redactQuestion(question: string): string {
  return question
    .replace(/[\p{Cc}]+/gu, " ")
    .replace(/[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\+?\(?\d[\d\s().-]{6,}\d/g, "[number]")
    .replace(/\d{5,}/g, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}
