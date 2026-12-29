/**
 * What a change does, in words a site's owner uses, for the top of the approvals page
 * (security-critical; rules 9, 12). The values themselves are change-values.ts's.
 *
 * Everything here is worked out from the values, never from what the proposer says about them:
 * - On a page visitors already have, every value that is changed is shown in full, before and after,
 *   under "Read these closely". Only what decides how a section looks is not.
 * - What is new is counted by kind only when it is made of Enid's own plain components with settings
 *   this file knows. Any other component, setting or kind of thing is shown in full there too (deny by
 *   default), never folded into a count.
 * - What goes away is always said: pages, addresses, forms and other sections by name, and texts, links
 *   and photos by how many.
 * - Links to other websites, contact details, account numbers, and characters that cannot be seen or
 *   pass for another are looked for in every new text and listed in view, however long the change is.
 *   They help a person look; finding none is not a promise, and the page does not say it is.
 * - Every text goes through shownText() or shownValue(): escaped, secrets hidden, odd characters named.
 *   A name someone else wrote is drawn apart from the page's own words, and is cut when it is long.
 * - Every step takes time in proportion to the change, however it was written.
 */
import { isPersonal, passOnText, withoutContacts, type FieldSpec, type Json, type JsonObject } from "@enidjs/core";
import { isRichText, type ChangedParts, type NodeChange, type PartChange, type ValueChange } from "./change-parts";
import {
  hasOddCharacters,
  plainText,
  renderChanges,
  shownPlaces,
  shownText,
  shownValue,
  VIEW_LIMITS,
  type TextOptions,
} from "./change-values";
import { html, Html } from "./html";

/** A page as it is now: its title, and whether it is the home page. */
export interface PageNow {
  title?: string;
  home?: boolean;
}

export interface ChangeSummary {
  /** One sentence: what this does to the site. */
  title: string;
  /** What changes, a line for each page and thing. */
  does: Html;
  /** What to look at before deciding, or null when nothing was spotted. */
  readonly check: Html | null;
  /** Every value this file does not sum up, before and after, or null. */
  readonly closely: Html | null;
  /** The words visitors read, page by page, each page behind a control that needs no script. */
  readonly words: Html;
}

/** Settings that only change how a section looks, when their value is a number, a yes or no, or one short word. */
const LOOK: ReadonlySet<string> = new Set(
  (
    "as align alignMd aspect background border columns columnsMd columnsLg direction fit gap height justify level loading padding " +
    "radius ratio rounded showOn size span spanMd spanLg tone variant weight width wrap"
  ).split(" "),
);
const isLook = (name: string, v: Json | undefined) =>
  v === undefined || (LOOK.has(name) && (typeof v === "string" ? /^[A-Za-z0-9-]{1,20}$/.test(v) : typeof v !== "object"));

/** What a value is to a reader. */
type Kind = "look" | "words" | "link" | "photo" | "part" | "setting";
/**
 * Enid's own components that only hold words, pictures, links and layout, and what each of their
 * settings besides the looks is. A component, a version, or a setting that is not here is unknown.
 */
const KNOWN: Readonly<Record<string, Readonly<Record<string, Kind>>>> = {
  "box@1": {},
  "stack@1": {},
  "grid@1": {},
  "text@1": { text: "words" },
  "richtext@1": { doc: "words" },
  "disclosure@1": { summary: "words", open: "look" },
  "icon@1": { name: "look", label: "words" },
  "image@1": { src: "photo", alt: "words" },
  "link@1": { href: "link", text: "words", newTab: "look" },
  "button@1": { label: "words", href: "link" },
  "form@1": { form: "part" },
  "testimonial@1": { testimonial: "part" },
  "fact@1": { fact: "part" },
};
/** A setting of a component that is not known: only for how it is called, since its value is shown in full. */
function guess(name: string, v: Json): Kind {
  if (typeof v !== "string") return isRichText(v) ? "words" : "setting";
  if (/^(?:form|tool|testimonial|fact):[\w.-]{1,120}$/.test(v)) return "part";
  if (/\s/.test(v)) return "words";
  if (/^(?:.*image|src|poster)$/i.test(name.slice(0, 40))) return "photo";
  return /^(?:[/#]|https?:|mailto:|tel:)/i.test(v) || ADDRESS_NAME.test(name) ? "link" : "words";
}

const ADDRESS_NAME = /^(?:action|canonical|href|image|poster|src|successPath|to|url)$/i;
const ADDRESS = /^\s*(?:[/\\#]|[a-z][a-z0-9+.-]*:\S)/i;
/** One of this site's own files, whose name is made of digits and letters nobody reads. */
const OWN_FILE = /^\/_enid\/[\w./-]+$/;
/** A label for a version of some wording, which no visitor reads. */
const VERSION = /^[A-Za-z0-9._-]{1,32}$/;
/** An address written inside a text. */
const WRITTEN = /(?:\b[a-z][a-z0-9+.-]{1,20}:\/\/|\bwww\.)[^\s<>"']{1,300}/gi;
const ACCOUNT =
  /\d(?:[ -]?\d){5}|\b(?:iban|account number|bank account|bank transfer|sort code|routing number|bitcoin|crypto|gift cards?)\b/i;
/** Words that ask for money to go somewhere: named before any other number. */
const MONEY =
  /\b(?:iban|account number|bank account|bank transfer|sort code|routing number|bitcoin|crypto|gift cards?|deposits?|pay|payments?)\b/i;
const HERE = "here.invalid";
/** How many of a list are in view before the rest is behind a control. */
const SHOWN = 12;
/** Characters of a name in view. */
const NAME = 120;

/** Where an address goes when it leaves this site, or null when it stays. */
function leavesTo(address: string): string | null {
  try {
    const url = new URL(address, `https://${HERE}`);
    return url.host === HERE && url.protocol === "https:" ? null : url.host || url.protocol;
  } catch {
    return "an address a browser cannot open";
  }
}

const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const cut = (s: string) => {
  const start = [...s.slice(0, NAME * 2)];
  return start.length > NAME || s.length > NAME * 2 ? `${start.slice(0, NAME).join("")}…` : s;
};
/** "a, b and c" */
const listed = (words: readonly (string | Html)[]): Html =>
  html`${words.map((w, i) => html`${i === 0 ? "" : i === words.length - 1 ? " and " : ", "}${w}`)}`;

/** Each single value inside a value, with the name it is under; rich text is one. */
function* leaves(v: Json | undefined, name: string): Generator<[string, Json]> {
  if (v === undefined || v === null) return;
  if (typeof v !== "object" || isRichText(v)) return void (yield [name, v]);
  if (Array.isArray(v)) for (const x of v) yield* leaves(x, name);
  else for (const [k, x] of Object.entries(v)) yield* leaves(x, k);
}

interface Named {
  name: string;
  value: Json;
}
/** What a page gains or loses, sorted by what it is to a reader. */
interface Side {
  words: Named[];
  links: string[];
  photos: string[];
  /** Other parts of the site it shows, by id. */
  parts: string[];
  /** Sections this file does not know, by component. */
  sections: string[];
}
const side = (): Side => ({ words: [], links: [], photos: [], parts: [], sections: [] });

/** A page, and what this change does to it. */
interface PageView {
  id: string;
  /** What the owner knows it as: its title now, or a new page's. */
  name: string;
  renamed: string | null;
  what: NodeChange["what"];
  now: Side;
  was: Side;
  /** Texts that were edited, not added or removed. */
  edited: { name: string; before: Json; after: Json }[];
  /** Values changed where they stand, by kind. */
  changed: Record<Exclude<Kind, "part" | "look">, number>;
  /** Sections that are now of another component. */
  swapped: number;
  moved: number;
  look: number;
  hiddenFromSearch: boolean | undefined;
}

/** A new page's own fields: what visitors, or people who search, read, and the picture a shared link shows. */
const PAGE_FIELDS: ReadonlySet<string> = new Set(["title", "description", "imageAlt", "image", "question", "answer"]);
const FORM_KEYS: ReadonlySet<string> = new Set(["title", "collection", "steps", "consent", "submitLabel", "successMessage"]);
const FORM_FIELD_KEYS: ReadonlySet<string> = new Set(["field", "required", "placeholder", "help", "label"]);
const FIELD_KEYS: ReadonlySet<string> = new Set("type label options max min integer notBefore personal".split(" "));
const only = (v: JsonObject, keys: ReadonlySet<string>) => Object.keys(v).every((k) => keys.has(k));

/** A new node's data, put back together from its values, or null when it is not a new one. */
function added(n: NodeChange): JsonObject | null {
  if (n.what !== "added") return null;
  const out: Record<string, Json> = {};
  for (const p of n.parts)
    for (const v of p.values) {
      if (p.section || v.at.length !== 1 || v.after === undefined) return null;
      out[v.at[0] as string] = v.after;
    }
  return out;
}

/** A new form, when it has nothing but questions, wording and consent; otherwise null. */
interface NewForm {
  title: string;
  into: string;
  asks: { field: string; label: string | null }[];
  /** Everything else a visitor reads on it. */
  says: string[];
  consent: string | null;
}
function newForm(id: string, d: JsonObject): NewForm | null {
  if (!only(d, FORM_KEYS) || !Array.isArray(d.steps)) return null;
  const consent = d.consent;
  // A consent that need not be given is not one: it is shown in full.
  if (
    consent !== undefined &&
    (!isObject(consent) ||
      !only(consent, new Set(["text", "version", "required"])) ||
      consent.required === false ||
      typeof consent.text !== "string")
  )
    return null;
  const out: NewForm = {
    title: typeof d.title === "string" ? d.title : id,
    into: String(d.collection ?? ""),
    asks: [],
    says: [],
    consent: isObject(consent) ? String(consent.text) : null,
  };
  const say = (...of: (Json | undefined)[]) => {
    for (const x of of) if (typeof x === "string" && x) out.says.push(x);
  };
  for (const step of d.steps) {
    if (!isObject(step) || !only(step, new Set(["id", "title", "description", "fields"])) || !Array.isArray(step.fields)) return null;
    say(step.title, step.description);
    for (const f of step.fields) {
      if (!isObject(f) || !only(f, FORM_FIELD_KEYS) || typeof f.field !== "string") return null;
      out.asks.push({ field: f.field, label: typeof f.label === "string" ? f.label : null });
      say(f.help, f.placeholder);
    }
  }
  say(d.submitLabel, d.successMessage);
  return out;
}

interface Field {
  label: string;
  personal: boolean;
  options: string[];
}
/** A new collection's fields by name, when it has nothing that decides who reads it or how long it is kept; otherwise null. */
function collectionFields(d: JsonObject): Map<string, Field> | null {
  if (!only(d, new Set(["name", "label", "fields"])) || !isObject(d.fields)) return null;
  const out = new Map<string, Field>();
  for (const [name, f] of Object.entries(d.fields)) {
    if (!isObject(f) || !only(f, FIELD_KEYS) || f.personal === false) return null;
    out.set(name, {
      label: typeof f.label === "string" ? f.label : name,
      personal: isPersonal(f as unknown as FieldSpec),
      options: (Array.isArray(f.options) ? f.options : []).map((o) => String(isObject(o) ? (o.label ?? o.value) : o)),
    });
  }
  return out;
}

/** What a change does to the owner's switches for connected sites, when it does nothing else to that node; otherwise null. */
interface Switched {
  kind: "collection" | "form";
  id: string;
  /** collection: each switch it sets, on or off. */
  sharing: { times?: boolean; customers?: boolean };
  /** form: the sites it starts to offer, with the words visitors read, and those it stops offering. */
  offers: { site: string; text: string }[];
  stops: string[];
}
function switched(n: NodeChange): Switched | null {
  if (n.what !== "changed" || (n.type !== "collection" && n.type !== "form")) return null;
  const top = n.type === "collection" ? "sharing" : "passOn";
  const values = n.parts.flatMap((p) => (p.section ? [null] : p.values));
  if (!values.length || values.some((v) => v?.at[0] !== top)) return null;
  const out: Switched = { kind: n.type, id: n.id, sharing: {}, offers: [], stops: [] };
  for (const v of values as ValueChange[]) {
    if (n.type === "collection") {
      const set = v.at.length === 1 ? v.after : v.at.length === 2 ? { [v.at[1] as string]: v.after ?? null } : null;
      if (!isObject(set)) return null;
      for (const [k, on] of Object.entries(set)) {
        if ((k === "times" || k === "customers") && typeof on === "boolean") out.sharing[k] = on;
        else if (k !== "largestParty" || typeof on !== "number") return null;
      }
      continue;
    }
    const sites = (x: Json | undefined) => (x === undefined ? [] : Array.isArray(x) ? x : [x]);
    const [before, after] = [sites(v.before), sites(v.after)];
    for (const [from, to, add] of [
      [after, before, true],
      [before, after, false],
    ] as const)
      for (const p of from) {
        if (!isObject(p) || typeof p.site !== "string" || !only(p, new Set(["site", "text"]))) return null;
        const same = to.find((q) => isObject(q) && q.site === p.site);
        // Other words for a site that stays are shown in full, before and after.
        if (same !== undefined && JSON.stringify(same) !== JSON.stringify(p)) return null;
        if (same !== undefined) continue;
        if (add) out.offers.push({ site: p.site, text: typeof p.text === "string" ? p.text : passOnText(p.site) });
        else out.stops.push(p.site);
      }
  }
  return out;
}

/** The first of a list in view, and the rest behind a control. */
function some(items: readonly Html[], shown = SHOWN): Html {
  const rest = items.slice(shown);
  return html`<ul>
      ${items.slice(0, shown).map((i) => html`<li>${i}</li>`)}
    </ul>
    ${
      rest.length
        ? html`<details>
            <summary>Show ${rest.length.toLocaleString("en")} more</summary>
            <ul>
              ${rest.map((i) => html`<li>${i}</li>`)}
            </ul>
          </details>`
        : ""
    }`;
}

const PART_WORDS: Readonly<Record<string, string>> = { form: "form", tool: "calculator", testimonial: "customer quote", fact: "fact" };

/**
 * The summary of a change, or null when its old values could not be read: then only the values
 * themselves are shown. `now` holds the pages as they are, by id.
 */
export function summarize(changed: ChangedParts, now: ReadonlyMap<string, PageNow>, options: TextOptions = {}): ChangeSummary | null {
  if (!changed.compared) return null;
  const text = (s: string) => shownText(s, options);
  /** A name someone else wrote, drawn so that it cannot pass for the page's own words. */
  const name = (s: string) => html`<b class="name">${text(cut(s))}</b>`;
  /** The same for a word or a sentence among others, which needs no weight. */
  const quoted = (s: string) => html`<span class="name">${text(cut(s))}</span>`;
  const names = (list: readonly string[]) =>
    html`${listed(list.slice(0, SHOWN).map(quoted))}${list.length > SHOWN ? ` and ${count(list.length - SHOWN, "more", "more")}` : ""}`;

  const pages: PageView[] = [];
  /** New addresses, by the page each shows. */
  const paths = new Map<string, string[]>();
  const files = { pictures: 0, other: 0 };
  const forms: NewForm[] = [];
  const stores = new Map<string, { label: string; fields: Map<string, Field> }>();
  const turned: Switched[] = [];
  let theme = false;
  let home: { from: string; to: string } | null = null;
  /** Everything that is not folded into words or a count. */
  const closely: NodeChange[] = [];
  const goneAddresses: string[] = [];

  // Addresses first: a page is named with its own.
  for (const n of changed.nodes) {
    const d = n.type === "route" ? added(n) : null;
    if (d && typeof d.page === "string" && only(d, new Set(["page"])))
      paths.set(d.page, [...(paths.get(d.page) ?? []), n.id.replace(/^route:/, "")]);
  }
  const made = new Map<string, Json | undefined>();
  for (const n of changed.nodes)
    if (n.type === "page" && n.what === "added")
      made.set(n.id, n.parts.find((p) => !p.section)?.values.find((v) => v.at.join() === "title")?.after);
  const named = (id: string) => {
    const title = now.get(id)?.title ?? made.get(id);
    return typeof title === "string" && title.trim() ? title : id;
  };

  for (const n of changed.nodes) {
    const d = added(n);
    if (n.type === "page")
      pages.push(pageView(n, named(n.id), [...(paths.get(n.id) ?? []), ...(now.get(n.id)?.home ? ["/"] : [])], closely));
    else if (n.type === "route" && d && typeof d.page === "string" && only(d, new Set(["page"]))) continue;
    else if (n.type === "route" && n.what === "removed") goneAddresses.push(n.id.replace(/^route:/, ""));
    else if (n.type === "asset" && d && typeof d.type === "string" && only(d, new Set("blob type width height alt name size".split(" ")))) {
      if (d.type.startsWith("image/")) files.pictures++;
      else files.other++;
    } else if (n.type === "theme" && n.what === "changed" && n.parts.every((p) => p.values.every((v) => v.at[0] === "tokens")))
      theme = true;
    else {
      const form = n.type === "form" && d ? newForm(n.id, d) : null;
      const fields = n.type === "collection" && d ? collectionFields(d) : null;
      const flips = switched(n);
      if (flips) turned.push(flips);
      else if (form) forms.push(form);
      else if (fields && d && typeof d.name === "string")
        stores.set(d.name, { label: typeof d.label === "string" ? d.label : d.name, fields });
      else closely.push(n);
      const to = n.id === "route:/" ? n.parts[0]?.values.find((v) => v.at.join() === "page") : undefined;
      if (typeof to?.before === "string" && typeof to.after === "string") home = { from: named(to.before), to: named(to.after) };
    }
  }
  // The home page before any other.
  goneAddresses.sort((a, b) => Number(b === "/") - Number(a === "/"));

  /* ---------- one line for each thing ---------- */

  const part = (id: string) => {
    const at = id.indexOf(":");
    const kind = at > 0 && Object.hasOwn(PART_WORDS, id.slice(0, at)) ? PART_WORDS[id.slice(0, at)] : null;
    return html`the ${kind ?? "part"} ${name(kind ? id.slice(at + 1) : id)}`;
  };
  const those = (list: readonly string[]) => {
    const each = [...new Set(list)];
    return html`${listed(each.slice(0, SHOWN).map(part))}${each.length > SHOWN ? ` and ${count(each.length - SHOWN, "more part")}` : ""}`;
  };
  const addresses = (list: readonly string[]) =>
    html`${listed(list.slice(0, SHOWN).map(text))}${list.length > SHOWN ? ` and ${count(list.length - SHOWN, "more address", "more addresses")}` : ""}`;
  const titled = (p: PageView) => {
    const at = paths.get(p.id) ?? [];
    return html`${name(p.name)}${now.get(p.id)?.home ? " (your home page)" : ""}${at.length ? html`${p.what === "added" ? " at " : ", now also at "}${addresses(at)}` : ""}`;
  };
  const has = (parts: (Html | string | number | false)[]) =>
    parts.filter((x): x is Html | string => typeof x === "string" || x instanceof Html);
  const lines: Html[] = pages.map((p) => {
    if (p.what === "removed") return html`The page ${titled(p)} is <strong>removed</strong>.`;
    const isNew = p.what === "added" ? "" : "new ";
    const c = p.changed;
    const gains = has([
      p.now.words.length && count(p.now.words.length, `${isNew}text`),
      p.now.photos.length && count(p.now.photos.length, `${isNew}photo`),
      p.now.links.length && count(p.now.links.length, `${isNew}link`),
      p.now.parts.length > 0 && those(p.now.parts),
      c.words && count(c.words, "text edited", "texts edited"),
      c.link && count(c.link, "link that now goes somewhere else", "links that now go somewhere else"),
      c.photo && count(c.photo, "photo swapped", "photos swapped"),
      p.swapped && count(p.swapped, "section turned into another kind", "sections turned into another kind"),
      c.setting && count(c.setting, "other setting"),
      p.now.sections.length > 0 && html`${count(p.now.sections.length, "other section")} to read closely`,
      p.moved && count(p.moved, "section moved", "sections moved"),
      p.look > 0 && p.what === "changed" && "how it looks",
    ]);
    const loses = has([
      p.was.parts.length > 0 && those(p.was.parts),
      p.was.sections.length > 0 &&
        html`${count(p.was.sections.length, "section")} (${names([...new Set(p.was.sections.map((c) => c.replace(/^.*\.|@\d+$/g, "")))])})`,
      p.was.words.length && count(p.was.words.length, "text"),
      p.was.links.length && count(p.was.links.length, "link"),
      p.was.photos.length && count(p.was.photos.length, "photo"),
    ]);
    return html`${p.what === "added" ? "New page: " : "Changed page: "}${titled(p)}${p.renamed === null ? "" : p.renamed.trim() ? html`, renamed to ${name(p.renamed)}` : ", which loses its name"}${gains.length ? html`: ${listed(gains)}` : ""}.
    ${loses.length ? html`<strong>It loses</strong> ${listed(loses)}.` : ""}`;
  });
  if (home) lines.unshift(html`<strong>Your home page becomes another page</strong>: ${name(home.to)} instead of ${name(home.from)}.`);
  for (const [page, at] of paths)
    if (!pages.some((p) => p.id === page)) lines.push(html`New address: ${addresses(at)}. It shows the page ${name(named(page))}.`);
  const other = goneAddresses.filter((a) => a !== "/");
  for (const a of other.length > 3 ? goneAddresses.filter((x) => x === "/") : goneAddresses)
    lines.push(
      a === "/"
        ? html`<strong>Your home page goes offline</strong>: its address / stops working.`
        : html`The address ${name(a)} stops working.`,
    );
  if (other.length > 3) lines.push(html`<strong>${other.length} addresses</strong> stop working.`);
  for (const hidden of [true, false]) {
    const of = pages.filter((p) => p.what !== "removed" && p.hiddenFromSearch === hidden);
    if (!of.length) continue;
    const which = of.length === pages.length && of.length > 1 ? "these pages" : names(of.map((p) => p.name));
    lines.push(
      hidden
        ? html`Google and other search engines are asked <strong>not</strong> to show ${which}.`
        : html`Google and other search engines may show ${which}.`,
    );
  }
  if (theme) lines.push(html`<strong>Colours and fonts</strong> change on the whole site.`);
  const label = (f: NewForm, ask: NewForm["asks"][number]) => ask.label ?? stores.get(f.into)?.fields.get(ask.field)?.label ?? ask.field;
  for (const f of forms) {
    const asks = f.asks.map((a) => {
      const choices = stores.get(f.into)?.fields.get(a.field)?.options ?? [];
      return html`${quoted(label(f, a))}${choices.length ? html` (a choice of ${names(choices)})` : ""}`;
    });
    lines.push(
      html`New form: ${name(f.title)}. It asks visitors for
      ${listed(asks)}.${f.says.length ? html` It also says: ${f.says.map((s, i) => html`${i ? " · " : ""}${quoted(s)}`)}` : ""}`,
    );
  }
  for (const [id, s] of stores) {
    // What a form in this change asks for is named with the form.
    const asked = new Set(forms.filter((f) => f.into === id).flatMap((f) => f.asks.map((a) => a.field)));
    const more = [...s.fields].filter(([field]) => !asked.has(field)).map(([, f]) => quoted(f.label));
    lines.push(
      html`New place to keep what visitors send:
      ${name(s.label)}.${more.length ? html` It ${asked.size ? "also keeps" : "keeps"} ${listed(more)}.` : ""}`,
    );
  }
  for (const s of turned) {
    const which = name(s.id.replace(/^(?:collection|form):/, ""));
    for (const [k, does] of [
      ["times", "ask which times are free"],
      ["customers", "send you customers, who are kept"],
    ] as const)
      if (s.sharing[k] !== undefined)
        lines.push(
          s.sharing[k]
            ? html`<strong>Sites you connect with may ${does}</strong>, in ${which}.`
            : html`Other sites may <strong>no longer</strong> ${does}, in ${which}.`,
        );
    if (s.kind === "collection" && s.sharing.times === undefined && s.sharing.customers === undefined)
      lines.push(html`The largest party connected sites may ask about changes, in ${which}.`);
    for (const o of s.offers)
      lines.push(
        html`The form ${which} offers to <strong>send a visitor's details to another website</strong>, ${name(o.site)}, if they tick a box:
          <span class="name">${text(o.text)}</span>`,
      );
    for (const site of s.stops) lines.push(html`The form ${which} no longer offers to send anything to ${name(site)}.`);
  }
  if (files.pictures) lines.push(html`${count(files.pictures, "photo")} added to your files.`);
  if (files.other) lines.push(html`${count(files.other, "file")} added to your files.`);
  const others = closely.filter((n) => n.type !== "page").length;
  if (others) lines.push(html`${count(others, "other change")} to how your site works. Read ${others === 1 ? "it" : "them"} closely.`);
  const edits = pages.some((p) => p.what === "changed" && closely.some((n) => n.id === p.id));

  /* ---------- what to look at ---------- */

  const checks = (): Html | null => {
    /** Every new text, under the name of its setting, for what is looked for in all of them. */
    const seen = new Map<string, Named>();
    const away = new Map<string, Map<string, string>>();
    const leaving = (address: string, under: string) => {
      const to = leavesTo(address);
      if (to) away.set(to, (away.get(to) ?? new Map<string, string>()).set(address, under));
    };
    for (const n of changed.nodes)
      for (const p of n.parts)
        for (const v of p.values)
          for (const [k, leaf] of leaves(v.after, v.at.at(-1) ?? "")) {
            const said = plainText(leaf);
            if (said === null || (n.type === "asset" && k !== "alt" && k !== "name")) continue;
            if (typeof leaf === "string" && (ADDRESS_NAME.test(k) || (ADDRESS.test(leaf) && !/\s/.test(leaf.trim())))) {
              if (!/^(?:form|tool|testimonial|fact|page|collection):[\w.-]+$/.test(leaf)) leaving(leaf, k);
            }
            for (const [m] of said.matchAll(WRITTEN)) leaving(m.toLowerCase().startsWith("www.") ? `https://${m}` : m, k);
            if (typeof leaf === "object") for (const href of linksIn(leaf)) leaving(href, k);
            // No visitor reads a colour, a font, the label of a version, or the name of one of the site's own files.
            if (n.type === "theme" || (k === "version" && VERSION.test(said)) || OWN_FILE.test(said)) continue;
            seen.set(`${k}\n${said}`, { name: k, value: leaf });
          }

    const out: Html[] = [];
    const gone = pages.filter((p) => p.what === "removed");
    const lost = pages.filter((p) => p.what === "changed" && p.was.parts.length);
    if (gone.length || goneAddresses.length || lost.length)
      out.push(
        html`<h3>It takes something off your site</h3>
          ${some([
            ...(goneAddresses[0] === "/" ? [html`Your home page: nothing is at / any more`] : []),
            ...lost.map((p) => html`${those(p.was.parts)}, from ${name(p.name)}`),
            ...gone.map((p) => html`The page ${titled(p)}`),
            ...other.map((a) => html`The address ${name(a)}`),
          ])}`,
      );
    if (away.size) {
      const address = (a: string, under: string) => shownValue(a, under, options);
      const sites = [...away].map(([to, all]) => {
        const every = [...all].map(([a, under]) => address(a, under));
        // A setting whose value is hidden as a secret does not say where it goes either.
        const secret = [...all].some(([a, under]) => address(a, under).value !== address(a, "").value);
        return html`${name(secret ? "an address that is hidden" : to)}: ${every.length === 1 ? every[0] : some(every, 3)}`;
      });
      out.push(
        html`<h3>It links to, or loads from, other websites (${away.size})</h3>
          ${some(sites)}`,
      );
    }
    const texts = [...seen.values()].map((x) => ({ ...x, said: plainText(x.value) as string }));
    /** The places in some texts where this is found, each once. */
    const places = (of: typeof texts, found: (s: string) => boolean) => {
      const each = new Map<string, Html>();
      for (const x of of) for (const h of shownPlaces(x.value, x.name, found, options)) each.set(h.value, h);
      return [...each.values()];
    };
    const contact = (s: string) => ACCOUNT.test(s) || withoutContacts(s) !== s;
    const contacts = texts.filter((x) => contact(x.said)).sort((a, b) => Number(MONEY.test(b.said)) - Number(MONEY.test(a.said)));
    if (contacts.length) {
      const all = places(contacts, contact);
      out.push(
        html`<h3>It shows contact details or numbers like these (${all.length})</h3>
          <p>Make sure they are yours.</p>
          ${some(all)}`,
      );
    }
    const odd = texts.filter((x) => hasOddCharacters(x.said));
    if (odd.length) {
      const all = places(odd, hasOddCharacters);
      out.push(
        html`<h3>Some text has characters that are hidden or look like others (${all.length})</h3>
          <p>Each one is named in brackets.</p>
          ${some(all)}`,
      );
    }
    const personal = forms.filter((f) => f.asks.some((a) => stores.get(f.into)?.fields.get(a.field)?.personal ?? true));
    if (personal.length)
      out.push(
        html`<h3>It asks your visitors for personal details</h3>
          ${some(personal.map((f) => html`${name(f.title)}: ${f.consent === null ? "visitors are not asked to agree to anything." : html`visitors have to agree to this: <span class="name">${text(f.consent)}</span>`}`))}`,
      );
    return out.length ? html`${out.map((c) => html`<div class="check">${c}</div>`)}` : null;
  };

  /* ---------- the words ---------- */

  const words = (): Html => {
    const list = (title: string, items: readonly Html[]) =>
      items.length
        ? html`<h4>${title}</h4>
            <ul class="words">
              ${items.map((i) => html`<li>${i}</li>`)}
            </ul>`
        : "";
    const texts = (of: Side) => of.words.map((i) => shownValue(i.value, i.name, options));
    const links = (of: Side) => [...new Set(of.links)].map(text);
    const isNew = (p: PageView) => p.what === "added";
    return html`${pages
      .filter((p) => p.edited.length || [p.now, p.was].some((x) => x.parts.length || x.words.length || x.links.length))
      .map(
        (p) =>
          html`<details class="page">
            <summary>${text(cut(p.name))}</summary>
            ${list(
              "Edited",
              p.edited.map(
                (e) => html`<del>${shownValue(e.before, e.name, options)}</del> <ins>${shownValue(e.after, e.name, options)}</ins>`,
              ),
            )}
            ${list(isNew(p) ? "On this page" : "New", texts(p.now))} ${list(isNew(p) ? "Its links go to" : "New links go to", links(p.now))}
            ${list("Goes away", texts(p.was))} ${list("Links that go away", links(p.was))}
          </details>`,
      )}`;
  };

  return {
    title: titleOf(pages, {
      home: home !== null,
      offline: goneAddresses[0] === "/",
      gone: goneAddresses.filter((a) => a !== "/").length,
      addresses: [...paths]
        .filter(([id]) => !pages.some((p) => p.id === id && p.what === "added"))
        .reduce((sum, [, at]) => sum + at.length, 0),
      theme,
      forms: forms.length,
      stores: stores.size,
      others,
      turned: turned.length > 0,
      files: files.pictures + files.other,
    }),
    does: html`<ul class="does">
        ${lines.map((l) => html`<li>${l}</li>`)}
      </ul>
      ${edits ? html`<p class="meta">Every edit to a page you already have is shown before and after.</p>` : ""}`,
    get check() {
      return checks();
    },
    get closely() {
      return closely.length
        ? html`<div class="changes">
            ${renderChanges({ nodes: closely, compared: true }, { ...options, limits: VIEW_LIMITS.one, page: 1, plain: now }).html}
          </div>`
        : null;
    },
    get words() {
      return words();
    },
  };
}

/** The addresses rich text links to. */
function* linksIn(v: Json): Generator<string> {
  if (Array.isArray(v)) for (const x of v) yield* linksIn(x);
  else if (isObject(v)) {
    if (v.type === "link" && typeof v.href === "string") yield v.href;
    for (const x of Object.values(v)) if (typeof x === "object") yield* linksIn(x);
  }
}

/** Puts a section's or a page's own values on one side, by kind; false when one of them is not known. */
function sort(into: Side, values: readonly Named[], kinds: Readonly<Record<string, Kind>>): boolean {
  const out = side();
  for (const { name, value } of values) {
    if (!Object.hasOwn(kinds, name) || kinds[name] === "look") {
      if (Object.hasOwn(kinds, name) ? typeof value === "object" : !isLook(name, value)) return false;
      continue;
    }
    const kind = kinds[name];
    if (kind === "words" && plainText(value) !== null) {
      if (plainText(value) !== "") out.words.push({ name, value });
      out.links.push(...linksIn(value));
    } else if (typeof value !== "string") return false;
    else if (kind === "link") out.links.push(value);
    else if (kind === "photo") out.photos.push(value);
    else if (kind === "part") out.parts.push(value);
    else return false;
  }
  for (const k of Object.keys(out) as (keyof Side)[]) (into[k] as unknown[]).push(...out[k]);
  return true;
}

/** One page's changes, sorted; whatever is changed where it stands, or is not known, also goes to `closely`. */
function pageView(n: NodeChange, name: string, paths: readonly string[], closely: NodeChange[]): PageView {
  const p: PageView = {
    id: n.id,
    name,
    renamed: null,
    what: n.what,
    now: side(),
    was: side(),
    edited: [],
    changed: { words: 0, link: 0, photo: 0, setting: 0 },
    swapped: 0,
    moved: 0,
    look: 0,
    hiddenFromSearch: undefined,
  };
  const full: PartChange[] = [];
  /** What a page or a section this file does not know loses: each value as what it seems to be, for the counts. */
  const loses = (values: readonly ValueChange[]) => {
    for (const v of values)
      for (const [k, leaf] of leaves(v.before, v.at.at(-1) ?? "")) {
        const kind = isLook(k, leaf) ? "look" : guess(k, leaf);
        if (kind === "words") p.was.words.push({ name: k, value: leaf });
        else if (kind === "link" || kind === "photo" || kind === "part") p.was[`${kind}s`].push(leaf as string);
      }
  };
  for (const part of n.parts) {
    const own = part.section === null;
    const component = part.section?.component ?? "";
    const kinds = Object.hasOwn(KNOWN, component) ? KNOWN[component] : undefined;
    const values = (which: "before" | "after") =>
      part.values.flatMap((v): Named[] => (v[which] === undefined ? [] : [{ name: v.at.join("."), value: v[which] as Json }]));
    if (own)
      for (const v of part.values)
        if (v.at.length === 1 && v.at[0] === "noindex" && typeof (v.after ?? false) === "boolean") p.hiddenFromSearch = v.after === true;

    if (part.what === "added" && !own) {
      if (kinds && sort(p.now, values("after"), kinds)) p.look++;
      else {
        p.now.sections.push(component);
        full.push(part);
      }
      continue;
    }
    if (part.what === "removed") {
      if (own || !kinds || !sort(p.was, values("before"), kinds)) {
        if (!own) p.was.sections.push(component);
        loses(part.values);
      }
      continue;
    }
    if (part.what === "added") {
      const rest = part.values.filter((v) => {
        if (v.at[0] === "noindex" && typeof v.after === "boolean") return false;
        for (const [k, leaf] of leaves(v.after, v.at.at(-1) ?? "")) {
          // Its own address, and what kind of page it is, say nothing a visitor or a search engine did not know.
          if (k === "canonical" ? paths.includes(leaf as string) : k === "type" && leaf === "faq") continue;
          if (!PAGE_FIELDS.has(k) || !["title", "description", "seo"].includes(v.at[0] ?? "") || plainText(leaf) === null) return true;
        }
        for (const [k, leaf] of leaves(v.after, v.at.at(-1) ?? ""))
          if (k === "image") p.now.photos.push(leaf as string);
          else if (k !== "canonical" && k !== "type") p.now.words.push({ name: k, value: leaf });
        return false;
      });
      if (rest.length) full.push({ ...part, values: rest });
      continue;
    }

    // Something visitors already have: every value but a look is shown, before and after.
    if (part.from && part.to) p.moved++;
    const rest = part.values.filter((v) => {
      const at = v.at.at(-1) ?? "";
      if (!own && v.at.length === 1 && isLook(at, v.before) && isLook(at, v.after)) {
        p.look++;
        return false;
      }
      // Its own address, as the one search engines should show, changes nothing.
      if (own && v.at.join(".") === "seo.canonical" && v.before === undefined && paths.includes(v.after as string)) return false;
      if (own && v.at.length === 1 && at === "title" && typeof v.after === "string") p.renamed = v.after;
      if (!own && v.at.join() === "component") {
        p.swapped++;
        return true;
      }
      const said = (value: Json): Kind => kinds?.[at] ?? guess(at, value);
      const [a, b] = [v.before === undefined ? null : said(v.before), v.after === undefined ? null : said(v.after)];
      // A form, or another part of the site, comes and goes by name, whichever way it does.
      if (a === "part" && typeof v.before === "string") p.was.parts.push(v.before);
      if (b === "part" && typeof v.after === "string") p.now.parts.push(v.after);
      if (a === "part" || b === "part") return true;
      const old = plainText(v.before ?? null);
      if (b === null && a === "words" && old !== null) p.was.words.push({ name: at, value: v.before as Json });
      else if (b === null && (a === "link" || a === "photo") && typeof v.before === "string") p.was[`${a}s`].push(v.before);
      else if (a !== null && b !== null && (b === "words" || b === "link" || b === "photo")) p.changed[b]++;
      else p.changed.setting++;
      if (a === "words" && b === "words" && old !== null && plainText(v.after ?? null) !== null)
        p.edited.push({ name: at, before: v.before as Json, after: v.after as Json });
      return true;
    });
    if (rest.length) full.push({ ...part, values: rest });
  }
  if (full.length) closely.push({ ...n, parts: full });
  return p;
}

interface More {
  home: boolean;
  offline: boolean;
  gone: number;
  addresses: number;
  theme: boolean;
  forms: number;
  stores: number;
  others: number;
  /** Whether it turns one of the owner's switches for connected sites. */
  turned: boolean;
  files: number;
}
function titleOf(pages: readonly PageView[], more: More): string {
  const of = (what: NodeChange["what"]) => pages.filter((p) => p.what === what).length;
  const parts = [
    more.offline && "takes your home page offline",
    more.home && "makes another page your home page",
    of("removed") && `removes ${count(of("removed"), "page")}`,
    more.gone && `takes away ${count(more.gone, "address", "addresses")}`,
    of("added") && `adds ${count(of("added"), "page")}`,
    of("changed") && `changes ${count(of("changed"), "page")}`,
    more.addresses && `adds ${count(more.addresses, "address", "addresses")}`,
    more.theme && "changes your colours and fonts",
    more.forms && `adds ${count(more.forms, "form")}`,
    more.stores && `adds ${count(more.stores, "place", "places")} to keep what visitors send`,
    more.turned && "changes what connected sites can do",
    more.others && `makes ${count(more.others, "change")} to how your site works`,
    more.files && `adds ${count(more.files, "file")}`,
  ].filter((x): x is string => typeof x === "string");
  if (!parts.length) return "It changes nothing on your site.";
  return `It ${parts.length < 2 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`}.`;
}
