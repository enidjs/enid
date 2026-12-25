/**
 * The site editor's words: what a part of the site, a field, and a change are called for a person
 * who runs a site and has never seen its code. Everything here is display only: it reads the graph,
 * the registry, and operations, and returns plain strings, which the html`` template escapes. The
 * operations themselves and the change sets' stored intents are never written from here.
 *
 * A name is only as specific as the code knows it to be: Enid's own components have fixed names, a
 * composite is named from its own name and fields, and anything else keeps its name as words.
 */
import {
  isComposite,
  type ComponentDef,
  type Finding,
  type Graph,
  type Id,
  type Instance,
  type Operation,
  type Registry,
} from "@enidjs/core";
import { describeOp } from "@enidjs/server";
import { locate } from "./editor-draft";
import { fieldsOf, labelOf } from "./editor-forms";

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const spaced = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .toLowerCase()
    .trim();
const own = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

/* ---------- parts of a page ---------- */

/** Enid's own components (packages/react), by id: a name, and what it is for. */
const PARTS: Readonly<Record<string, readonly [string, string]>> = {
  box: ["Box", "Holds other parts, with its own background and edges."],
  stack: ["Row or column", "Puts parts next to each other, or under each other."],
  grid: ["Columns", "Puts parts side by side in columns."],
  text: ["Text", "A heading or a line of text."],
  richtext: ["Paragraphs", "Longer text, with headings, lists, and links."],
  image: ["Photo", "A photo or a picture."],
  link: ["Link", "Words that lead to a page."],
  button: ["Button", "A button that leads to a page."],
  icon: ["Icon", "A small symbol."],
  input: ["Form box", "A box a visitor types in."],
  disclosure: ["Text that opens", "A line that shows more when a visitor presses it."],
  form: ["Form", "One of your site's forms."],
  calculator: ["Calculator", "One of your site's calculators."],
  fact: ["Checked fact", "A fact that was checked and approved for your site."],
  embed: ["Video", "A YouTube or Vimeo video."],
  testimonial: ["Customer quote", "A customer's own words, once approved."],
  list: ["List of records", "What a signed-in visitor has sent you."],
  record: ["One record", "One thing a signed-in visitor has sent you."],
};
/** Short names composites often have, as words. */
const SHORT: Readonly<Record<string, string>> = {
  cta: "Message with a button",
  faq: "Questions and answers",
  "faq-item": "Question and answer",
  nav: "Menu",
};
const BOX_AS: Readonly<Record<string, string>> = { header: "Header", footer: "Footer", nav: "Menu" };

const idOf = (ref: string) => ref.split("@")[0] ?? ref;

/** What a component is called: "Headline and photo", "Services", "Text". */
export function partName(ref: string, def: ComponentDef<unknown> | null | undefined): string {
  const id = idOf(ref);
  const last = id.split(".").pop() ?? id;
  if (!isComposite(def ?? undefined)) {
    const known = own(PARTS, id);
    if (known) return known[0];
  } else if (def && last === "hero") {
    const kinds = fieldsOf(def);
    if (kinds.some((f) => f.name === "headline")) return kinds.some((f) => f.kind === "image") ? "Headline and photo" : "Headline";
  }
  return own(SHORT, last) ?? (capital(spaced(last)) || ref);
}

/** What an Enid component is for, or "" for any other. */
export const partHelp = (ref: string, def: ComponentDef<unknown> | null | undefined) =>
  isComposite(def ?? undefined) ? "" : (own(PARTS, idOf(ref))?.[1] ?? "");

/** An instance's name: a box says which part of the page it is, when it is one. */
export function instanceName(inst: Instance, registry: Registry): string {
  const as = (inst.props as { as?: unknown }).as;
  const box = idOf(inst.component) === "box" && typeof as === "string" ? own(BOX_AS, as) : undefined;
  return box ?? partName(inst.component, registry.get(inst.component));
}

/** A composite's own description, with the components it mentions called what the editor calls them. */
export function plainDescription(text: string, registry: Registry): string {
  return text.replace(/\b[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*(?:@\d+)?/g, (token) => {
    if (!token.includes("@") && !token.includes(".")) return token;
    const ref = token.includes("@") ? token : registry.refs().find((r) => idOf(r) === token);
    const def = ref ? registry.get(ref) : undefined;
    return ref && def ? `“${partName(ref, def)}”` : token;
  });
}

const SUMMARY_PROPS = ["headline", "heading", "title", "label", "question", "name", "text", "alt"];
/** What a form, a fact, a quote, or a calculator says it is, in its own node. */
const NODE_WORDS = ["title", "label", "statement", "quote", "displayName", "name"];

/** A few of the words a visitor sees in a part, to tell it from its neighbours: its own, or those of what it holds. */
export function summaryOf(inst: Instance, graph: Graph, registry: Registry): string {
  const props = inst.props as Record<string, unknown>;
  const key = SUMMARY_PROPS.find((k) => typeof props[k] === "string" && props[k] !== "");
  if (key) return clip(String(props[key]), 80);
  for (const v of Object.values(props)) {
    const data = typeof v === "string" ? (graph.get(v)?.data as Record<string, unknown> | undefined) : undefined;
    const word = data && NODE_WORDS.map((k) => data[k]).find((x) => typeof x === "string" && x !== "");
    if (word) return clip(String(word), 80);
  }
  const inside: string[] = [];
  const walk = (list: readonly Instance[]) => {
    for (const c of list) {
      if (inside.length >= 4) return;
      const p = c.props as Record<string, unknown>;
      const k = SUMMARY_PROPS.find((x) => typeof p[x] === "string" && p[x] !== "");
      if (k) inside.push(String(p[k]));
      else for (const s of Object.values(c.slots ?? {})) walk(s);
    }
  };
  for (const s of Object.values(inst.slots ?? {})) walk(s);
  if (inside.length) return clip(inside.join(", "), 80);
  // Another component's own text, when it has none of the usual fields.
  const def = registry.get(inst.component);
  const text = def
    ? fieldsOf(def).find((f) => (f.kind === "text" || f.kind === "longtext") && typeof props[f.name] === "string")
    : undefined;
  return text ? clip(String(props[text.name]), 80) : "";
}

/** A slot's name, as a heading over what is in it. */
export const slotName = (slot: string) => (slot === "children" ? "What is inside" : capital(spaced(slot)));

/* ---------- changes ---------- */

export interface Known {
  /** The site with the changes applied (or as it is now, for a change made earlier). */
  after: Graph;
  /** The site before them, when it is known: it names what they remove. */
  before?: Graph | undefined;
  registry: Registry;
}

const slotsIn = (g: Graph | undefined, id: Id) => {
  const n = g?.get(id);
  return ((n?.data as { slots?: unknown } | undefined)?.slots ?? {}) as Record<string, Instance[]>;
};
const titleIn = (g: Graph | undefined, id: Id) => {
  const n = g?.get(id);
  const title = (n?.data as { title?: unknown } | undefined)?.title;
  return n?.type === "page" && typeof title === "string" && title ? title : null;
};
const ROUTE = "route:";
const REDIRECT = "redirect:";

/**
 * Operations as sentences a site owner reads: "Headline changed to “…”, in Headline and photo on
 * “Our prices”". One change a person made can be several operations (a new page is the page and its
 * address), so there may be fewer lines than operations. Never empty for a list that is not.
 */
export function changeLines(ops: readonly Operation[], known: Known): string[] {
  const { after, before, registry } = known;
  const created = new Map(ops.flatMap((o) => (o.op === "createNode" ? [[o.nodeId, o] as const] : [])));
  const deleted = new Set(ops.flatMap((o) => (o.op === "deleteNode" ? [o.nodeId] : [])));
  const pageName = (id: Id) => {
    const made = (created.get(id)?.data as { title?: unknown } | undefined)?.title;
    return `“${clip(titleIn(after, id) ?? titleIn(before, id) ?? (typeof made === "string" && made ? made : id), 80)}”`;
  };
  const find = (nodeId: Id, id: Id): Instance | null => {
    const here = locate(slotsIn(after, nodeId), id) ?? locate(slotsIn(before, nodeId), id);
    if (here) return here.inst;
    for (const o of ops) {
      const added = o.op === "addInstance" && o.nodeId === nodeId ? locate({ added: [o.instance] }, id) : null;
      if (added) return added.inst;
    }
    return null;
  };
  const partOf = (nodeId: Id, id: Id, given?: Instance) => {
    const inst = given ?? find(nodeId, id);
    if (!inst) return "A section";
    const said = summaryOf(inst, after, registry);
    return `${instanceName(inst, registry)}${said ? ` (${clip(said, 50)})` : ""}`;
  };
  const pageOfRoute = (id: Id) => {
    const data = (created.get(id) ?? before?.get(id))?.data as { page?: unknown } | undefined;
    return typeof data?.page === "string" ? data.page : null;
  };
  const line = (o: Operation, i: number): string | null => {
    switch (o.op) {
      case "createNode": {
        if (o.type === "page") {
          const route = ops.find(
            (r) =>
              r.op === "createNode" &&
              r.type === "route" &&
              !(deleted.has(r.nodeId) && !after.has(r.nodeId)) &&
              (r.data as { page?: unknown }).page === o.nodeId,
          );
          return `New page ${pageName(o.nodeId)}${route ? ` at ${route.nodeId.slice(ROUTE.length)}` : ""}`;
        }
        if (o.type === "route") {
          const page = (o.data as { page?: unknown }).page;
          if (typeof page !== "string") return describeOp(o);
          return created.get(page)?.type === "page" ? null : `Page ${pageName(page)} moved to ${o.nodeId.slice(ROUTE.length)}`;
        }
        if (o.type === "redirect")
          return `Visitors to ${o.nodeId.slice(REDIRECT.length)} are sent to ${clip(String((o.data as { to?: unknown }).to ?? ""), 80)}`;
        if (o.type === "asset") return "";
        if (o.type === "theme") return "Colours and fonts changed";
        return describeOp(o);
      }
      case "deleteNode": {
        if (o.nodeId.startsWith(ROUTE)) {
          const page = pageOfRoute(o.nodeId);
          const path = o.nodeId.slice(ROUTE.length);
          if (
            page &&
            (deleted.has(page) ||
              ops.some((r) => r.op === "createNode" && r.type === "route" && (r.data as { page?: unknown }).page === page))
          )
            return null;
          return page ? `Page ${pageName(page)} taken off ${path}` : `Nothing is at ${path} any more`;
        }
        if (o.nodeId.startsWith(REDIRECT)) return `Visitors to ${o.nodeId.slice(REDIRECT.length)} are no longer sent to another page`;
        return before?.get(o.nodeId)?.type === "page" || (!before && !after.has(o.nodeId) && [...deleted].some((d) => d.startsWith(ROUTE)))
          ? `Page ${pageName(o.nodeId)} deleted`
          : describeOp(o);
      }
      case "setField": {
        if (o.nodeId.startsWith(REDIRECT)) return `Visitors to ${o.nodeId.slice(REDIRECT.length)} are sent to ${clip(String(o.value), 80)}`;
        const type = after.get(o.nodeId)?.type ?? before?.get(o.nodeId)?.type;
        const at = o.path.join(".");
        if (type === "theme") return at === "tokens.color" ? "Colours changed" : at === "tokens.font" ? "Fonts changed" : describeOp(o);
        if (type !== "page") return describeOp(o);
        if (at === "title") {
          const old = titleIn(before, o.nodeId);
          return old && old !== o.value
            ? `Page “${clip(old, 80)}” renamed to “${clip(String(o.value), 80)}”`
            : `Page ${pageName(o.nodeId)} renamed`;
        }
        if (at === "description") return `Description changed on ${pageName(o.nodeId)}`;
        if (at === "seo" || at.startsWith("seo.")) return `What search results show changed for ${pageName(o.nodeId)}`;
        return describeOp(o);
      }
      case "setProp": {
        const inst = find(o.nodeId, o.instanceId);
        const def = inst ? registry.get(inst.component) : undefined;
        const field = def ? fieldsOf(def).find((f) => f.name === o.prop) : undefined;
        const words =
          (field?.kind === "text" || field?.kind === "longtext" || field?.kind === "link") && typeof o.value === "string" && o.value !== "";
        const what = field?.label ?? labelOf(o.prop);
        const where = inst ? `, in ${instanceName(inst, registry)}` : "";
        return `${what} changed${words ? ` to “${clip(String(o.value), 80)}”` : ""}${where} on ${pageName(o.nodeId)}`;
      }
      case "addInstance": {
        const last = ops[i - 1];
        // Clearing a field replaces the section where it stands: one change, not two.
        const again = last?.op === "removeInstance" && last.instanceId === o.instance.id && last.nodeId === o.nodeId;
        return `${partOf(o.nodeId, o.instance.id, find(o.nodeId, o.instance.id) ?? o.instance)} ${again ? "changed on" : "added to"} ${pageName(o.nodeId)}`;
      }
      case "removeInstance": {
        const next = ops[i + 1];
        if (next?.op === "addInstance" && next.instance.id === o.instanceId && next.nodeId === o.nodeId) return null;
        return `${partOf(o.nodeId, o.instanceId)} removed from ${pageName(o.nodeId)}`;
      }
      case "moveInstance":
        return `${partOf(o.nodeId, o.instanceId)} moved on ${pageName(o.nodeId)}`;
      default:
        return describeOp(o);
    }
  };
  const lines = ops.map(line);
  const said = [...new Set(lines.filter((l): l is string => l !== null && l !== ""))];
  if (said.length || !ops.length) return said;
  return lines.includes("") ? ["A photo uploaded, not used on a page yet"] : ops.map(describeOp);
}

/* ---------- checks ---------- */

/**
 * A warning about a change, for the person who made it. The checks write for whoever reads change
 * sets, agents included; the ones an owner meets are said here in the editor's own words, and any
 * other is shown as it was written.
 */
export function warningText(f: Finding, known: Known): string {
  const { after, registry } = known;
  const title = f.nodeId ? titleIn(after, f.nodeId) : null;
  if (f.code === "visual.review") return "This changes how your pages look. Preview the site and look at a few pages before you publish.";
  if (!title || !f.nodeId) return f.message;
  const page = `“${clip(title, 80)}”`;
  const at = f.instanceId ? locate(slotsIn(after, f.nodeId), f.instanceId) : null;
  const where = at ? `${instanceName(at.inst, registry)} on ${page}` : page;
  switch (f.code) {
    case "seo.title":
      return `The name of ${page} shows best in search results when it is 10 to 60 characters long.`;
    case "seo.description":
      return `Give ${page} a description of 50 to 160 characters that says what the page offers. Search results show it.`;
    case "seo.duplicate_title":
      return `Another page has the same name as ${page}. Give each page its own, so people can tell them apart in search results.`;
    case "seo.duplicate_description":
      return `Another page has the same description as ${page}. Give each page its own.`;
    case "page.emptied":
      return `This leaves ${page} with nothing on it.`;
    case "page.mostly_removed":
      return `This removes most of what is on ${page}.`;
    case "a11y.alt":
      return `A photo has no description: ${where}. Say what it shows, for people who cannot see it.`;
    case "a11y.link_text":
      return `A link does not say where it goes: ${where}. Use words like “See our prices”.`;
    default:
      return f.message;
  }
}

/* ---------- dates ---------- */

const MONTHS = "January February March April May June July August September October November December".split(" ");
/** "25 December, 13:00 UTC", with the year when it is not this one. */
export function dateWords(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const two = (n: number) => String(n).padStart(2, "0");
  const year = d.getUTCFullYear() === now.getUTCFullYear() ? "" : ` ${d.getUTCFullYear()}`;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}
