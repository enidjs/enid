/**
 * The site editor at /_enid/edit (Enid v1 item 2; docs/proposals/2026-12-03-site-editor-plan.md).
 *
 * A form editor for a site's owner and editors, server-rendered without script, built like the
 * approvals page and next to it. It is a client of the existing services, in process:
 * - every edit is a change set proposed through the change-set service, which validates it,
 *   decides it with decide(), and audits it (AGENTS.md rules 2 and 3). The editor adds no write
 *   path and no role check: a refusal from decide() is shown as a sentence;
 * - Preview, Publish, Discard, and Roll back are the services' preview, publishAs, reject, and
 *   rollback; images go through the upload service; leads through the records service; the ask
 *   box through the Site Manager's ask.
 * Security: a signed-in person only (never a token); every post carries the per-session token and
 * passes checkFormToken (Origin, Sec-Fetch-Site, the __Host-enid-approvals cookie); every post's
 * keys are exactly its form's keys (rule 6); every value on a page is escaped (rule 12); leads are
 * shown as visitors' text (rule 9); the page runs no script and styles by nonce.
 */
import {
  FONT_NAMES,
  isComposite,
  jsonEqual,
  MAX_BLOB_BYTES,
  rebaseOperations,
  REDIRECT_PREFIX,
  resolveTheme,
  type ActorRef,
  type AuthAdapter,
  type ChangeSetRecord,
  type ComponentDef,
  type Finding,
  type Graph,
  type Id,
  type Instance,
  type Json,
  type JsonObject,
  type Operation,
  type Registry,
} from "@enidjs/core";
import { AskError, type SiteManagerAsk } from "@enidjs/agents/builtin";
import { createNonce } from "@enidjs/react";
import {
  ChangeSetError,
  checkFormToken,
  describeOp,
  normalizePath,
  PolicyDeniedError,
  RecordsError,
  routeId,
  UploadError,
  type ChangeSetService,
  type Environment,
  type GraphService,
  type RecordsService,
  type RecordView,
  type UploadService,
  type VersionService,
} from "@enidjs/server";
import {
  DRAFT_PREFIX,
  findDrafts,
  freshId,
  idsIn,
  locate,
  MAX_DRAFT_OPS,
  mergeOps,
  nodeIds,
  pagesOf,
  withFreshIds,
  workingSite,
  type Drafts,
  type PageInfo,
  type WorkingSite,
} from "./editor-draft";
import { fieldName, fieldsOf, groupFields, parseProps, type FieldSpec } from "./editor-forms";
import {
  BROKEN,
  controls,
  editorHeaders,
  fieldHtml,
  hidden,
  html,
  messagePage,
  pathList,
  shell,
  technical,
  time,
  waitingNote,
  type DraftBar,
  type FieldError,
  type Html,
  type Notice,
  type Shell,
} from "./editor-render";
import {
  changeLines,
  clip,
  dateWords,
  instanceName,
  partHelp,
  partName,
  plainDescription,
  slotName,
  summaryOf,
  warningText,
  type Known,
} from "./editor-words";

/** A starting point for a new page: the instances of its main slot (a starter exports these). */
export interface PageTemplate {
  id: string;
  name: string;
  description?: string;
  main: readonly Instance[];
}

export interface EditorDeps {
  projectId: string;
  env: Environment;
  auth: AuthAdapter | undefined;
  changeSets: ChangeSetService | undefined;
  graph: GraphService | undefined;
  versions?: VersionService | undefined;
  uploads?: UploadService | undefined;
  records?: RecordsService | undefined;
  siteManager?: SiteManagerAsk | undefined;
  registry: Registry;
  imageHosts: readonly string[];
  allowedOrigins: readonly string[];
  pageTemplates?: readonly PageTemplate[] | undefined;
  /** The page's form token and the cookie that carries it (shared with the approvals page). */
  formToken: (request: Request) => { token: string; setCookie?: string };
  /** A request body, or null when it is larger than max. */
  readCapped: (request: Request, max: number) => Promise<Uint8Array | null>;
  /** Where a person who is not signed in signs in, when the site has a page for it (development sign-in). */
  signInLink?: (request: Request) => { href: string; label: string } | null;
}

/** Everything a screen needs about this request. */
interface Ctx {
  request: Request;
  nonce: string;
  by: ActorRef;
  who: string;
  csrf: string;
  setCookie: string | undefined;
  drafts: Drafts;
  site: WorkingSite;
  pages: PageInfo[];
}

interface Extra {
  notice?: Notice | undefined;
  errors?: FieldError[] | undefined;
  /** The fields of a refused post, shown again. */
  posted?: URLSearchParams | undefined;
  status?: number;
  /** A draft whose publish hit a conflict: it is closed now, and can be proposed again against the live site. */
  conflict?: ChangeSetRecord | undefined;
  /** It cannot be proposed again as it is (the notice says why): it is listed, without the button. */
  stuck?: boolean;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:\-/]{0,127}$/;
export const NONCE = /^[A-Za-z0-9+/]{22,}={0,2}$/;
const SLOT_ORDER = ["main", "header", "footer"];
const SLOT_LABELS: Readonly<Record<string, string>> = { header: "Top of this page", main: "On this page", footer: "Bottom of this page" };
/** Where an added part goes, inside a sentence. */
const SLOT_PLACES: Readonly<Record<string, string>> = { header: "the top of the page", main: "the page", footer: "the bottom of the page" };
/** How many pages, enquiries, and changes a list shows before "Show N more". */
const FIRST = { pages: 8, records: 10, changes: 3 } as const;
/** How many of a form's records the Enquiries screen reads. */
const MOST_RECORDS = 100;
const FORM_MAX = 256 * 1024;
/** The longest search title a page's seo may hold (the page schema's own limit). */
const SEO_TITLE_MAX = 70;
const SEO_DESCRIPTION_MAX = 200;
const UPLOAD_MAX = MAX_BLOB_BYTES + 512 * 1024;
const COLOR_KEYS = ["accent", "accentText", "background", "text", "textMuted", "surface", "muted", "border", "danger"] as const;
/** The colours people come here to change; the others are under "More colours". */
const MAIN_COLORS: readonly string[] = ["accent", "accentText", "background", "text"];
const COLORS: Readonly<Record<(typeof COLOR_KEYS)[number], readonly [string, string]>> = {
  accent: ["Buttons and links", "Your main colour."],
  accentText: ["Words on buttons", "Keep it easy to read on the colour above."],
  background: ["Page background", "Behind everything."],
  text: ["Main text", "Headings and paragraphs."],
  textMuted: ["Quiet text", "Small print and side notes."],
  surface: ["Cards and boxes", "Behind parts that stand out from the page."],
  muted: ["Quiet areas", "Behind calmer parts of the page."],
  border: ["Lines and edges", "Around cards and between parts."],
  danger: ["Error messages", "When a visitor fills in a form wrongly."],
};
const fontLabel = (name: string) => ({ sans: "Plain (sans)", serif: "Classic (serif)" })[name] ?? slotName(name);

const FONT_FOR = { heading: "Headings", body: "Paragraphs" } as const;

const STALE_TEXT =
  "Your draft was changed in another tab or window after this page was opened, so nothing was saved. Check this page as it is now, then make the change again.";

const DONE: Readonly<Record<string, string>> = {
  saved: "Draft saved. Visitors do not see it until you publish.",
  unchanged: "Nothing was different, so there was nothing to save.",
  waiting:
    "Draft saved and sent for approval. An owner or admin needs to approve it before it goes live. What you change next starts a new draft.",
  published: "Published. Visitors see your changes now.",
  discarded: "Draft thrown away. The live site did not change.",
  restarted: "Your changes are a draft again, on top of the site as it is now. Check them, then publish.",
  "rolled-back": "Done. The version you chose is back, and visitors see it now.",
};

const words = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
/** A component's name in stored intents and new ids; what a person reads comes from editor-words. */
const shortName = (ref: string) => {
  const last = (ref.split("@")[0] ?? ref).split(".").pop() ?? ref;
  return last.charAt(0).toUpperCase() + last.slice(1);
};
const pageTitle = (p: PageInfo) => p.title || p.id;
const slotsOf = (p: PageInfo) => [
  ...SLOT_ORDER.filter((s) => s in p.slots || s === "main"),
  ...Object.keys(p.slots)
    .filter((s) => !SLOT_ORDER.includes(s))
    .sort(),
];
const redirect = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
const q = (params: Record<string, string>) => new URLSearchParams(params).toString();

export function createEditor(deps: EditorDeps) {
  const { projectId } = deps;

  const nonceOf = (request: Request) => {
    const n = request.headers.get("x-nonce");
    return n && NONCE.test(n) ? n : createNonce();
  };
  const page = (nonce: string, status: number, body: string, setCookie?: string) =>
    new Response(body, {
      status,
      headers: { ...editorHeaders(nonce, deps.imageHosts), ...(setCookie ? { "Set-Cookie": setCookie } : {}) },
    });
  const message = (request: Request, status: number, title: string, text: string, link?: { href: string; label: string }) => {
    const nonce = nonceOf(request);
    return page(nonce, status, messagePage(nonce, title, text, link));
  };

  /** A refusal from decide() as a sentence, with where to confirm it is you when that is what is missing. */
  const refusal = (request: Request, e: PolicyDeniedError) => {
    const stepUp = e.reason === "step_up_required" ? deps.auth?.stepUpUrl?.(request) : null;
    return `That was refused (${e.reason}). Nothing was changed. ${stepUp ? `You need to sign in again first. Confirm it is you at ${stepUp}, then try again.` : e.message}`;
  };

  /** The signed-in person and the site as they are editing it, or the response that says why not. */
  async function load(request: Request): Promise<Ctx | Response> {
    if (!deps.changeSets || !deps.graph || !deps.auth)
      return message(
        request,
        404,
        "Site editor",
        "The site editor is not set up on this site yet. Ask whoever built it to add change sets, the graph, and sign-in.",
      );
    if (request.headers.get("authorization") !== null)
      return message(
        request,
        403,
        "Site editor",
        "The site editor is for a person signed in to this site. Agents and tokens use /_enid/api/change-sets.",
      );
    const session = await deps.auth.authenticate(request);
    if (!session) {
      const to = deps.auth.stepUpUrl?.(request) ?? null;
      return to
        ? redirect(to)
        : message(
            request,
            401,
            "Sign in",
            "Sign in to this site to edit it, then open this page again.",
            deps.signInLink?.(request) ?? undefined,
          );
    }
    if (session.actor.type === "system")
      return message(request, 403, "Site editor", "A request cannot act as the system. Sign in as a person.");
    // The session's id travels with the person, as on the operator API: a session-aware policy (Enid
    // Auth) re-reads it on every decision, so a recent sign-in counts as step-up and a revoked or
    // expired session stops at once (plan P6). Change sets store the person, never the session.
    const by: ActorRef = { type: session.actor.type, id: session.actor.id, ...(session.sessionId ? { session: session.sessionId } : {}) };
    const { token, setCookie } = deps.formToken(request);
    try {
      const drafts = await findDrafts(deps.changeSets, projectId, by);
      const site = await workingSite(deps.graph, projectId, by, deps.registry, drafts.current, deps.env);
      return {
        request,
        nonce: nonceOf(request),
        by,
        who: `${session.actor.id} (${session.actor.role ?? "person"})`,
        csrf: token,
        setCookie,
        drafts,
        site,
        pages: pagesOf(site.graph),
      };
    } catch (e) {
      if (e instanceof PolicyDeniedError)
        return message(request, 403, "Site editor", `You may not read this site (${e.reason}). Ask an owner for access.`);
      if (e instanceof ChangeSetError) return message(request, 409, "Site editor", e.message);
      throw e;
    }
  }

  /** What names the draft's changes: the site with them, and without. */
  const known = (ctx: Ctx): Known => ({ after: ctx.site.graph, before: ctx.site.before, registry: ctx.site.registry });
  const nameIn = (ctx: Ctx, inst: Instance) => instanceName(inst, ctx.site.registry);
  const summary = (ctx: Ctx, inst: Instance) => summaryOf(inst, ctx.site.graph, ctx.site.registry);
  const draftBar = (ctx: Ctx): DraftBar => ({
    id: ctx.drafts.current?.id ?? null,
    changes: changeLines(ctx.drafts.current?.ops ?? [], known(ctx)),
    broken: ctx.site.broken,
    waiting: ctx.drafts.waiting,
  });
  /** A screen. bar: false on a screen that says itself what is a draft, or that is not about one. */
  const render = (
    ctx: Ctx,
    { bar, ...s }: Omit<Shell, "nonce" | "who" | "csrf" | "draft"> & { bar?: false | "lead" },
    body: Html,
    extra: Extra = {},
  ) =>
    page(
      ctx.nonce,
      extra.status ?? 200,
      shell(
        {
          ...s,
          nonce: ctx.nonce,
          who: ctx.who,
          csrf: ctx.csrf,
          draft: bar === false ? undefined : { ...draftBar(ctx), lead: bar === "lead" },
          notice: extra.notice ?? s.notice,
          errors: extra.errors,
        },
        body,
      ),
      ctx.setCookie,
    );
  const doneNotice = (url: URL): Notice | undefined => {
    const code = url.searchParams.get("done");
    return code && Object.hasOwn(DONE, code) ? { kind: "done", text: DONE[code] as string } : undefined;
  };
  const findPage = (ctx: Ctx, id: string | null) => (id && ID.test(id) ? (ctx.pages.find((p) => p.id === id) ?? null) : null);
  const allPaths = (ctx: Ctx) => ctx.pages.flatMap((p) => p.paths).sort();
  const showImage = (src: string) => {
    if (src.startsWith("/") && !src.startsWith("//")) return true;
    try {
      const u = new URL(src);
      return u.protocol === "https:" && deps.imageHosts.includes(u.hostname);
    } catch {
      return false;
    }
  };
  const siteDef = (ctx: Ctx, ref: string) => ctx.site.registry.get(ref) ?? null;
  const describe = (ctx: Ctx, ref: string, def: ComponentDef<unknown>) => {
    if (!isComposite(def)) return partHelp(ref, def);
    const d = (ctx.site.graph.get(def.composite.nodeId)?.data as { description?: unknown } | undefined)?.description;
    return typeof d === "string" ? plainDescription(d, ctx.site.registry) : "";
  };
  const findingErrors = (findings: readonly Finding[]): FieldError[] =>
    findings
      .filter((f) => f.level === "error")
      .slice(0, 10)
      .map((f) => ({ field: "", label: "", text: f.message }));

  /* ---------------------------------------------------------------------------------------- */
  /* Saving: one draft per person                                                             */
  /* ---------------------------------------------------------------------------------------- */

  type Saved =
    | { kind: "saved"; status: "approved" | "awaiting_approval"; id: Id }
    | { kind: "empty" }
    | { kind: "invalid"; findings: Finding[] }
    | { kind: "refused"; status: number; text: string };

  const intentFor = (prev: string | undefined, label: string) => {
    const before = prev?.startsWith(DRAFT_PREFIX) ? prev.slice(DRAFT_PREFIX.length).trim() : "";
    const text = `${DRAFT_PREFIX} ${before ? `${before}; ` : ""}${label}`;
    return text.length > 500 ? `${DRAFT_PREFIX} …${text.slice(text.length - 480)}` : text;
  };

  /** Retires the person's earlier drafts after a new one replaced them. A failure leaves one stale, retired on the next save. */
  async function retire(ctx: Ctx, ids: readonly (Id | undefined)[], reason: string) {
    for (const id of ids) {
      if (!id) continue;
      try {
        await (deps.changeSets as ChangeSetService).reject(projectId, id, ctx.by, { reason, kind: "not_now" });
      } catch (e) {
        if (!(e instanceof ChangeSetError)) throw e;
      }
    }
  }

  /** The draft's operations with these added, proposed as one change set against the draft's base. */
  async function save(ctx: Ctx, ops: readonly Operation[], label: string, base?: string): Promise<Saved> {
    const cs = deps.changeSets as ChangeSetService;
    const current = ctx.drafts.current;
    const merged = mergeOps(current?.ops ?? [], ops);
    if (merged.length > MAX_DRAFT_OPS)
      return {
        kind: "refused",
        status: 409,
        text: `Your draft is full: it already holds ${current?.ops.length ?? 0} changes. Nothing was saved. Publish the draft or throw it away, then make this change.`,
      };
    if (merged.length === 0) {
      await retire(ctx, [current?.id, ...ctx.drafts.stale], "Emptied in the site editor.");
      return { kind: "empty" };
    }
    try {
      const r = await cs.propose(
        { projectId, intent: intentFor(current?.intent, label), ops: merged, base: base ?? current?.baseVersion ?? ctx.site.base },
        ctx.by,
      );
      if (r.status === "invalid") return { kind: "invalid", findings: r.findings };
      if (r.status !== "approved" && r.status !== "awaiting_approval")
        return { kind: "refused", status: 409, text: `Nothing was saved: the change is ${r.status} (${r.reason}).` };
      if (current) {
        // The old draft is retired first, and only once (reject changes its status only from
        // approved): if another save or a publish got to it since this page was read, this save was
        // made from a draft that is gone, so it is withdrawn, and the person reloads.
        try {
          await cs.reject(projectId, current.id, ctx.by, { reason: `Replaced by ${r.id} in the site editor.`, kind: "not_now" });
        } catch (e) {
          if (!(e instanceof ChangeSetError)) throw e;
          await retire(ctx, [r.id], "Withdrawn: the draft it was made from had changed.");
          return { kind: "refused", status: 409, text: STALE_TEXT };
        }
      }
      await retire(ctx, ctx.drafts.stale, `Replaced by ${r.id} in the site editor.`);
      return { kind: "saved", status: r.status, id: r.id };
    } catch (e) {
      if (e instanceof PolicyDeniedError) return { kind: "refused", status: 403, text: refusal(ctx.request, e) };
      if (e instanceof ChangeSetError) return { kind: "refused", status: 400, text: e.message };
      throw e;
    }
  }

  /** After a save: on to `next`, or the screen again with what went wrong. */
  function afterSave(r: Saved, next: string, again: (extra: Extra) => Response | Promise<Response>, posted?: URLSearchParams) {
    switch (r.kind) {
      case "saved":
        return redirect(`${next}${next.includes("?") ? "&" : "?"}done=${r.status === "approved" ? "saved" : "waiting"}`);
      case "empty":
        return redirect(`${next}${next.includes("?") ? "&" : "?"}done=saved`);
      case "invalid":
        return again({
          status: 400,
          errors: findingErrors(r.findings),
          notice: { kind: "error", text: "Nothing was saved: the change does not fit the site. Fix what is listed, then save again." },
          posted,
        });
      case "refused":
        return again({ status: r.status, notice: { kind: "error", text: r.text }, posted });
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Screens                                                                                  */
  /* ---------------------------------------------------------------------------------------- */

  function homeScreen(ctx: Ctx, extra: Extra = {}) {
    const item = (p: PageInfo) =>
      html`<li>
        <a href="/_enid/edit/page?${q({ id: p.id })}">${pageTitle(p)}</a>
        <span class="meta"
          >${p.paths.length ? p.paths.map((path, i) => html`${i ? ", " : ""}${path === "/" ? "Home page" : html`<span>${path}</span>`}`) : "Not on the site: it has no web address"}</span
        >
      </li>`;
    const [first, rest] = [ctx.pages.slice(0, FIRST.pages), ctx.pages.slice(FIRST.pages)];
    const body = html` <h2>Pages</h2>
      ${
        ctx.pages.length
          ? html`<p>Choose a page to change its words and photos.</p>
              <ul class="list pick">
                ${first.map(item)}
              </ul>
              ${
                rest.length
                  ? html`<details>
                      <summary>Show ${words(rest.length, "more page", "more pages")}</summary>
                      <ul class="list pick">
                        ${rest.map(item)}
                      </ul>
                    </details>`
                  : html``
              }`
          : html`<p>Your site has no pages yet. Add the first one, and it is listed here.</p>`
      }
      <p><a class="button" href="/_enid/edit/new-page">Add a page</a></p>
      ${
        deps.siteManager
          ? html`<h2>Ask the Site Manager</h2>
              <form method="post" action="/_enid/edit/ask" class="card">
                ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}
                <div class="field">
                  <label for="f-task">What should change?</label>
                  <p class="hint" id="f-task-hint">
                    The Site Manager is an AI assistant. It suggests changes, and you decide: nothing goes live before someone approves it
                    on the <a href="/_enid/approvals">Approvals</a> page.
                  </p>
                  <textarea id="f-task" name="task" required maxlength="4000" rows="3" aria-describedby="f-task-hint"></textarea>
                </div>
                <div class="field check">
                  <input type="checkbox" id="f-dry" name="dryRun" value="true" checked />
                  <label for="f-dry"
                    >Practice only: change nothing and send nothing to Approvals
                    <span class="sub"
                      >Whoever looks after your site can read what it would have suggested. Untick this to get suggestions.</span
                    ></label
                  >
                </div>
                <button type="submit">Ask the Site Manager</button>
              </form>`
          : html``
      }`;
    return render(ctx, { title: "Your site", nav: "pages", notice: doneNotice(new URL(ctx.request.url)), bar: "lead" }, body, extra);
  }

  function sectionCard(ctx: Ctx, p: PageInfo, inst: Instance, index: number, count: number, back: string) {
    const name = nameIn(ctx, inst);
    const text = summary(ctx, inst);
    const called = `${name}${text ? `: ${text}` : ""}`;
    const move = (dir: "up" | "down", label: string) =>
      html`<form method="post" action="/_enid/edit/section-move" class="inline">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", p.id)}${hidden("id", inst.id)}${hidden("dir", dir)}${hidden("back", back)}
        <button type="submit" aria-label="${label} ${called}">${label}</button>
      </form>`;
    return html`<li>
      <div class="row">
        <div class="grow"><strong>${name}</strong>${text ? html` <span class="meta">${text}</span>` : html``}</div>
        <a class="button" href="/_enid/edit/section?${q({ page: p.id, id: inst.id })}" aria-label="Edit ${called}">Edit</a>
      </div>
      <details>
        <summary aria-label="${count > 1 ? "Move or remove" : "Remove"} ${called}">${count > 1 ? "Move or remove" : "Remove"}</summary>
        <div class="row">
          ${index > 0 ? move("up", "Move up") : html``} ${index < count - 1 ? move("down", "Move down") : html``}
          <a
            class="button away"
            href="/_enid/edit/confirm?${q({ action: "remove", page: p.id, id: inst.id })}"
            aria-label="Remove ${called}"
            >Remove</a
          >
        </div>
      </details>
    </li>`;
  }

  function pageScreen(ctx: Ctx, url: URL, extra: Extra = {}) {
    const p = findPage(ctx, url.searchParams.get("id") ?? extra.posted?.get("page") ?? null);
    if (!p)
      return message(ctx.request, 404, "Page not found", "That page is not on your site. Choose one from the list.", {
        href: "/_enid/edit",
        label: "Your pages",
      });
    const posted = extra.posted;
    const path = p.paths[0] ?? "";
    const val = (k: string, v: string) => posted?.get(k) ?? v;
    const err = (k: string) => extra.errors?.find((e) => e.field === k)?.text;
    const errLine = (k: string) => (err(k) ? html`<p class="err" id="f-${k}-err">${err(k)}</p>` : html``);
    const back = `/_enid/edit/page?${q({ id: p.id })}`;
    const home = p.paths.includes("/");
    const at = home
      ? "Your home page"
      : p.paths.length
        ? `On your site at ${p.paths.join(", ")}`
        : "Not on the site: it has no web address";
    const body = html` <p><a href="/_enid/edit">All pages</a> · ${at}</p>
      ${slotsOf(p).map((slot) => {
        const list = p.slots[slot] ?? [];
        const label = SLOT_LABELS[slot] ?? slotName(slot);
        const hint =
          slot === "main"
            ? list.length
              ? "The parts of this page, from top to bottom. Choose Edit to change words and photos."
              : "Nothing here yet. Add a section, and it shows here to edit."
            : list.length
              ? "Changes here are for this page only. Your other pages have their own."
              : "Nothing here yet.";
        return html`<h2>${label}</h2>
          <p class="hint">${hint}</p>
          ${
            list.length
              ? html`<ul class="list" aria-label="${label}">
                  ${list.map((inst, i) => sectionCard(ctx, p, inst, i, list.length, back))}
                </ul>`
              : html``
          }
          <p>
            <a class="button" href="/_enid/edit/add?${q({ page: p.id, slot })}"
              >Add ${slot === "main" ? "a section" : `to ${SLOT_PLACES[slot] ?? `“${label}”`}`}</a
            >
          </p>`;
      })}
      <h2>About this page</h2>
      <details ${posted ? html`open` : html``}>
        <summary>${path && path !== "/" ? "Page name, search description, and web address" : "Page name and search description"}</summary>
        <form method="post" action="/_enid/edit/page-save" class="card">
          ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", p.id)}
          <div class="field">
            <label for="f-title">Page name</label>
            <p class="hint" id="f-title-hint">Shown in the browser tab and in search results.</p>
            ${errLine("title")}
            <input
              type="text"
              id="f-title"
              name="title"
              value="${val("title", p.title)}"
              maxlength="200"
              required
              aria-describedby="f-title-hint"
            />
          </div>
          <div class="field">
            <label for="f-description">Search description</label>
            <p class="hint" id="f-description-hint">A sentence or two that search results can show under the page name. Optional.</p>
            ${errLine("description")}
            <textarea id="f-description" name="description" maxlength="500" rows="3" aria-describedby="f-description-hint">
${val("description", p.description)}</textarea>
          </div>
          ${
            path && path !== "/"
              ? html`<div class="field">
                    <label for="f-path">Web address</label>
                    <p class="hint" id="f-path-hint">The part after your site's name, like /about.</p>
                    ${errLine("path")}
                    <input
                      type="text"
                      id="f-path"
                      name="path"
                      value="${val("path", path)}"
                      maxlength="120"
                      required
                      aria-describedby="f-path-hint"
                    />
                  </div>
                  <div class="field check">
                    <input
                      type="checkbox"
                      id="f-redirect"
                      name="redirect"
                      value="true"
                      ${posted && !posted.get("redirect") ? html`` : html`checked`}
                    />
                    <label for="f-redirect">If the address changes, send visitors from the old one to the new one</label>
                  </div>`
              : html``
          }
          <button type="submit" class="primary">Save draft</button>
        </form>
      </details>
      ${
        home
          ? html`<p class="hint">Your home page cannot be deleted: it is what visitors see first.</p>`
          : html`<p><a class="button away" href="/_enid/edit/confirm?${q({ action: "delete-page", page: p.id })}">Delete this page</a></p>`
      }`;
    return render(ctx, { title: pageTitle(p), nav: "pages", notice: doneNotice(url) }, body, { ...extra, notice: extra.notice });
  }

  /** The form fields of a component, filled from a value or a refused post. */
  function fieldsHtml(def: ComponentDef<unknown>, props: Record<string, unknown>, extra: Extra) {
    const { main, layout } = groupFields(fieldsOf(def));
    const wrong = (f: FieldSpec) => extra.errors?.find((e) => e.field === f.name)?.text;
    const one = (f: FieldSpec, inLayout: boolean) =>
      fieldHtml(f, {
        value: props[f.name] ?? (extra.posted ? undefined : f.default),
        posted: extra.posted ? (extra.posted.get(fieldName(f.name)) ?? "") : undefined,
        error: wrong(f),
        uploads: deps.uploads !== undefined,
        layout: inLayout,
        showImage,
      });
    return html`${main.map((f) => one(f, false))}
    ${
      layout.length
        ? html`<details ${layout.some(wrong) || !main.length ? html`open` : html``}>
            <summary>Layout settings</summary>
            <p class="hint">How this part looks. You can leave all of these as they are.</p>
            ${layout.map((f) => one(f, true))}
          </details>`
        : html``
    }`;
  }
  const multipart = (def: ComponentDef<unknown>) => deps.uploads !== undefined && fieldsOf(def).some((f) => f.kind === "image");

  function sectionScreen(ctx: Ctx, url: URL, extra: Extra = {}) {
    const p = findPage(ctx, url.searchParams.get("page") ?? extra.posted?.get("page") ?? null);
    const id = url.searchParams.get("id") ?? extra.posted?.get("id") ?? null;
    const at = p && id && ID.test(id) ? locate(p.slots, id) : null;
    if (!p || !at)
      return message(ctx.request, 404, "Section not found", "That section is not on this page any more.", {
        href: "/_enid/edit",
        label: "Your pages",
      });
    const def = siteDef(ctx, at.inst.component);
    const name = nameIn(ctx, at.inst);
    const back = `/_enid/edit/section?${q({ page: p.id, id: at.inst.id })}`;
    const slotNames = [...new Set([...(def?.slots ?? []), ...Object.keys(at.inst.slots ?? {})])];
    const crumbs = html`<p>
      <a href="/_enid/edit/page?${q({ id: p.id })}">${pageTitle(p)}</a>
      ${at.trail.slice(0, -1).map((t) => html` › <a href="/_enid/edit/section?${q({ page: p.id, id: t.id })}">${nameIn(ctx, t)}</a>`)} ›
      ${name}
    </p>`;
    const fields = def ? fieldsOf(def) : [];
    const form = def
      ? html`<form
          method="post"
          action="/_enid/edit/section-save"
          class="card"
          ${multipart(def) ? html` enctype="multipart/form-data"` : html``}
        >
          ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", p.id)}${hidden("id", at.inst.id)}
          ${fieldsHtml(def, at.inst.props as Record<string, unknown>, extra)}
          <button type="submit" class="primary">Save draft</button>
        </form>`
      : html`<p class="warn">
          The code that shows this part is missing from your site, so it cannot be edited here. Ask whoever looks after your site.
        </p>`;
    const inside = slotNames.map((slot) => {
      const list = at.inst.slots?.[slot] ?? [];
      const label = slotName(slot);
      return html`<h2>${label}</h2>
        ${
          list.length
            ? html`<ul class="list" aria-label="${label}">
                ${list.map((c, i) => sectionCard(ctx, p, c, i, list.length, back))}
              </ul>`
            : html`<p class="hint">Nothing here yet. What you add shows here to edit.</p>`
        }
        <p>
          <a class="button" href="/_enid/edit/add?${q({ page: p.id, parent: at.inst.id, slot })}"
            >${slot === "items" ? "Add an item" : slot === "children" ? "Add something inside" : `Add to “${label}”`}</a
          >
        </p>`;
    });
    // A part with no words or photos of its own only holds others: those come first.
    const holds = def !== null && slotNames.length > 0 && groupFields(fields).main.length === 0;
    const help = def ? describe(ctx, at.inst.component, def) : "";
    const body = html`${crumbs}${help ? html`<p class="hint">${help}</p>` : html``}
    ${
      holds
        ? html`${inside}${
            fields.length
              ? html`<h2>How it looks</h2>
                  ${form}`
              : html``
          }`
        : html`${form}${inside}`
    }
    ${technical(html`<p class="meta">Component <code>${at.inst.component}</code>, id <code>${at.inst.id}</code>, on page <code>${p.id}</code></p>`)}
    ${pathList(allPaths(ctx))}`;
    return render(ctx, { title: `Edit ${name}`, nav: "pages", notice: doneNotice(url) }, body, extra);
  }

  /** Where an add goes: a page slot, or a slot of an instance. Null when there is no such place. */
  function placeOf(ctx: Ctx, params: { get(k: string): string | null }) {
    const p = findPage(ctx, params.get("page"));
    const slot = params.get("slot") ?? "";
    const parentId = params.get("parent") || null;
    if (!p || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(slot)) return null;
    if (!parentId) return slotsOf(p).includes(slot) ? { p, slot, parent: null, list: p.slots[slot] ?? [] } : null;
    const at = ID.test(parentId) ? locate(p.slots, parentId) : null;
    if (!at) return null;
    const def = siteDef(ctx, at.inst.component);
    if (!(def?.slots ?? []).includes(slot) && !(slot in (at.inst.slots ?? {}))) return null;
    return { p, slot, parent: at.inst, list: at.inst.slots?.[slot] ?? [] };
  }
  /** Components that can be added here: none with a required field this editor cannot fill. */
  const addable = (ctx: Ctx) =>
    ctx.site.registry
      .refs()
      .map((ref) => ({ ref, def: ctx.site.registry.get(ref) as ComponentDef<unknown> }))
      .filter(({ def }) => !fieldsOf(def).some((f) => f.required && f.kind === "unsupported"));

  function addScreen(ctx: Ctx, url: URL, extra: Extra = {}) {
    const params = extra.posted ?? url.searchParams;
    const place = placeOf(ctx, params);
    if (!place)
      return message(ctx.request, 404, "Not found", "There is no such place on the page. Start again from the page.", {
        href: "/_enid/edit",
        label: "Your pages",
      });
    const nameOf = (r: string) => partName(r, siteDef(ctx, r));
    const where = place.parent
      ? `${nameIn(ctx, place.parent)}${place.slot === "items" || place.slot === "children" ? "" : `, “${slotName(place.slot)}”`}`
      : (SLOT_PLACES[place.slot] ?? `“${slotName(place.slot)}”`);
    const ref = params.get("component");
    const chosen = ref ? addable(ctx).find((a) => a.ref === ref) : undefined;
    const choices = `/_enid/edit/add?${q({ page: place.p.id, slot: place.slot, ...(place.parent ? { parent: place.parent.id } : {}) })}`;
    const crumbs = html`<p>
      <a href="/_enid/edit/page?${q({ id: place.p.id })}">${pageTitle(place.p)}</a>
      ${place.parent ? html` › <a href="/_enid/edit/section?${q({ page: place.p.id, id: place.parent.id })}">${nameIn(ctx, place.parent)}</a>` : html``}
      › ${chosen ? html`<a href="${choices}">Add something</a> › ${nameOf(chosen.ref)}` : "Add something"}
    </p>`;
    if (chosen) {
      const help = describe(ctx, chosen.ref, chosen.def);
      const last = place.list.length ? "It goes last. You can move it up afterwards." : "";
      const body = html`${crumbs}
        <p class="hint">${[help, last].filter(Boolean).join(" ")}</p>
        <form
          method="post"
          action="/_enid/edit/section-add"
          class="card"
          ${multipart(chosen.def) ? html` enctype="multipart/form-data"` : html``}
        >
          ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", place.p.id)}${hidden("slot", place.slot)}${hidden("parent", place.parent?.id ?? "")}${hidden("component", chosen.ref)}
          ${fieldsHtml(chosen.def, {}, extra)}
          <button type="submit" class="primary">Add to draft</button>
        </form>
        ${pathList(allPaths(ctx))}`;
      return render(ctx, { title: `Add ${nameOf(chosen.ref)}`, nav: "pages" }, body, extra);
    }
    const all = addable(ctx);
    // What this place already holds comes first; then sections made for this site; then single parts.
    const here = new Set(place.list.map((i) => i.component));
    const held = place.parent?.component.split("@")[0] ?? "";
    const suggested = (r: string) => here.has(r) || (held.endsWith("s") && r.split("@")[0] === held.slice(0, -1));
    const inner = innerParts(ctx);
    const likely = place.parent ? all.filter((a) => suggested(a.ref)) : [];
    const left = all.filter((a) => !likely.includes(a));
    const sections = left.filter((a) => isComposite(a.def) && !inner.has(a.ref));
    const pieces = left.filter((a) => isComposite(a.def) && inner.has(a.ref));
    const blocks = left.filter((a) => !isComposite(a.def));
    const list = (of: readonly { ref: string; def: ComponentDef<unknown> }[]) =>
      html`<ul class="list pick">
        ${of.map((a) => {
          const help = describe(ctx, a.ref, a.def);
          return html`<li>
            <a href="${choices}&amp;${q({ component: a.ref })}">${nameOf(a.ref)}</a>
            <span class="meta">${help || a.ref}</span>
          </li>`;
        })}
      </ul>`;
    const more = (label: string, of: readonly { ref: string; def: ComponentDef<unknown> }[]) =>
      of.length
        ? html`<details>
            <summary>${label}</summary>
            ${list(of)}
          </details>`
        : html``;
    const body = html`${crumbs}
      <p>Choose what to add. You fill it in next, and nothing is live until you publish.</p>
      ${
        likely.length
          ? html`<h2>Fits here</h2>
              ${list(likely)}${more("Ready-made sections", sections)}`
          : sections.length
            ? html`<h2>Ready-made sections</h2>
                ${list(sections)}`
            : html`<p>This site has no ready-made sections.</p>`
      }
      ${more("Parts that usually go inside a section", pieces)}${more("Single parts, like a text, a photo, or a button", blocks)}`;
    return render(ctx, { title: `Add to ${where}`, nav: "pages" }, body, extra);
  }

  /** Components this site uses only inside other parts, never as a section of a page: a service, a question. */
  function innerParts(ctx: Ctx): Set<string> {
    const [top, nested] = [new Set<string>(), new Set<string>()];
    const walk = (list: readonly Instance[], into: Set<string>) => {
      for (const i of list) {
        into.add(i.component);
        for (const c of Object.values(i.slots ?? {})) walk(c, nested);
      }
    };
    for (const p of ctx.pages) for (const l of Object.values(p.slots)) walk(l, top);
    return new Set([...nested].filter((r) => !top.has(r)));
  }

  function newPageScreen(ctx: Ctx, extra: Extra = {}) {
    const posted = extra.posted;
    const err = (k: string) => extra.errors?.find((e) => e.field === k)?.text;
    const chosen = posted?.get("template") ?? (deps.pageTemplates?.[0] ? `t:${deps.pageTemplates[0].id}` : "blank");
    const option = (value: string, label: string, hint: string) =>
      html`<div class="check">
        <input type="radio" id="f-template-${value}" name="template" value="${value}" ${value === chosen ? html`checked` : html``} />
        <label for="f-template-${value}">${label}${hint ? html` <span class="sub">${hint}</span>` : html``}</label>
      </div>`;
    const body = html`<p><a href="/_enid/edit">All pages</a></p>
      <form method="post" action="/_enid/edit/page-new" class="card">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}
        <div class="field">
          <label for="f-title">Page name</label>
          <p class="hint" id="f-title-hint">Shown in the browser tab and in search results, like “About us”.</p>
          ${err("title") ? html`<p class="err">${err("title")}</p>` : html``}
          <input
            type="text"
            id="f-title"
            name="title"
            value="${posted?.get("title") ?? ""}"
            maxlength="200"
            required
            aria-describedby="f-title-hint"
          />
        </div>
        <div class="field">
          <label for="f-path">Web address</label>
          <p class="hint" id="f-path-hint">The part after your site's name. Start with /, like /about.</p>
          ${err("path") ? html`<p class="err">${err("path")}</p>` : html``}
          <input
            type="text"
            id="f-path"
            name="path"
            value="${posted?.get("path") ?? ""}"
            maxlength="120"
            required
            aria-describedby="f-path-hint"
          />
        </div>
        <fieldset id="f-template">
          <legend>Start from</legend>
          ${err("template") ? html`<p class="err">${err("template")}</p>` : html``}
          ${(deps.pageTemplates ?? []).map((t) => option(`t:${t.id}`, t.name, t.description ?? ""))}
          ${option("blank", "A blank page", "It has the top and bottom of your home page, and a heading.")}
          ${
            ctx.pages.length
              ? html`<details ${chosen.startsWith("copy:") ? html`open` : html``}>
                  <summary>Or copy one of your pages</summary>
                  ${ctx.pages.map((p) => option(`copy:${p.id}`, pageTitle(p), ""))}
                </details>`
              : html``
          }
        </fieldset>
        <button type="submit" class="primary">Add to draft</button>
      </form>`;
    return render(ctx, { title: "Add a page", nav: "pages" }, body, extra);
  }

  const themeNode = (g: Graph): [Id, JsonObject] | null => {
    for (const [id, n] of g) if (n.type === "theme") return [id, n.data];
    return null;
  };

  function themeScreen(ctx: Ctx, url: URL, extra: Extra = {}) {
    const found = themeNode(ctx.site.graph);
    const theme = resolveTheme(found?.[1] ?? {});
    const posted = extra.posted;
    const err = (k: string) => extra.errors?.find((e) => e.field === k)?.text;
    const fonts: readonly string[] = FONT_NAMES;
    const color = (k: (typeof COLOR_KEYS)[number]) => {
      const id = `f-color-${k}`;
      const [label, hint] = COLORS[k];
      const wrong = err(id.slice(2));
      return html`<div class="field">
        <label for="${id}">${label}</label>
        <p class="hint" id="${id}-hint">${hint}</p>
        ${wrong ? html`<p class="err">${wrong}</p>` : html``}
        <input
          type="color"
          id="${id}"
          name="color.${k}"
          value="${posted?.get(`color.${k}`) ?? theme.color[k]}"
          aria-describedby="${id}-hint"
        />
      </div>`;
    };
    const others = COLOR_KEYS.filter((k) => !MAIN_COLORS.includes(k));
    const body = html`<p>These are used on every page. Press a colour to change it.</p>
      <form method="post" action="/_enid/edit/theme-save" class="card">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}
        <fieldset>
          <legend>Colours</legend>
          ${COLOR_KEYS.filter((k) => MAIN_COLORS.includes(k)).map(color)}
          <details ${others.some((k) => err(`color-${k}`)) ? html`open` : html``}>
            <summary>More colours</summary>
            ${others.map(color)}
          </details>
        </fieldset>
        <fieldset>
          <legend>Fonts</legend>
          ${(["heading", "body"] as const).map((k) => {
            const current = posted?.get(`font.${k}`) ?? theme.font[k];
            const wrong = err(`font-${k}`);
            return html`<div class="field">
              <label for="f-font-${k}">${FONT_FOR[k]}</label>
              ${wrong ? html`<p class="err">${wrong}</p>` : html``}
              <select id="f-font-${k}" name="font.${k}">
                ${fonts.map((f) =>
                  f === current
                    ? html`<option value="${f}" selected>${fontLabel(f)}</option>`
                    : html`<option value="${f}">${fontLabel(f)}</option>`,
                )}
              </select>
            </div>`;
          })}
        </fieldset>
        <button type="submit" class="primary">Save draft</button>
      </form>`;
    return render(ctx, { title: "Colours and fonts", nav: "theme", notice: doneNotice(url) }, body, extra);
  }

  async function publishScreen(ctx: Ctx, url: URL, extra: Extra = {}) {
    const d = ctx.drafts.current;
    let versions: { id: string; at: string; first: boolean; said: string[]; parent: string | null; live: boolean }[] = [];
    let versionsNote = "";
    if (deps.versions) {
      try {
        const history = await deps.versions.history(projectId, ctx.by, 40);
        const live = history.find((h) => h.liveIn.includes(deps.env))?.id ?? null;
        for (const h of history) {
          let published = h.changeSetId === null;
          let said = [h.intent ?? "An empty site, before anything was published. Putting it back takes every page off your site."];
          if (!published && h.changeSetId) {
            const cs = await (deps.changeSets as ChangeSetService).get(projectId, h.changeSetId, ctx.by).catch(() => null);
            published = cs?.resultVersion === h.id && (cs.status === "published" || cs.status === "rolled_back");
            // The editor's own changes are said in its words; another change keeps the words of whoever made it.
            if (cs?.ops.length && cs.intent.startsWith(DRAFT_PREFIX))
              said = changeLines(cs.ops, { after: ctx.site.graph, registry: ctx.site.registry });
          }
          if (published)
            versions.push({ id: h.id, at: h.createdAt, first: h.changeSetId === null, said, parent: h.parent, live: h.id === live });
        }
        versions = versions.slice(0, 20);
      } catch (e) {
        if (!(e instanceof ChangeSetError)) throw e;
        versionsNote = `Your account cannot see what was published before (${e instanceof PolicyDeniedError ? e.reason : e.message}). Ask an owner for access.`;
      }
    } else versionsNote = "This site does not keep a list of what was published.";
    const lines = (said: readonly string[], cls = "changes") =>
      html`<ul class="${cls}">
        ${said.map((l) => html`<li>${clip(l, 300)}</li>`)}
      </ul>`;
    const exact = (ops: readonly Operation[], findings: readonly Finding[] = []) =>
      technical(
        html`<ul class="changes meta">
          ${ops.map((op) => html`<li>${describeOp(op)}</li>`)} ${findings.map((f) => html`<li>${f.message}</li>`)}
        </ul>`,
      );
    const warnings = d?.findings.filter((f) => f.level === "warning") ?? [];
    const draft = d
      ? html`<h2>Your draft</h2>
          <div class="card">
            <p>Visitors do not see these changes until you publish.</p>
            ${ctx.site.broken ? BROKEN : html``}${lines(changeLines(d.ops, known(ctx)))}
            ${
              warnings.length
                ? html`<div class="warn">
                    <p><strong>Worth a look before you publish</strong></p>
                    ${lines([...new Set(warnings.map((f) => warningText(f, known(ctx))))])}
                  </div>`
                : html``
            }
            <div class="row">
              <form method="post" action="/_enid/edit/preview" class="inline">
                ${controls(ctx.csrf, d.id)}<button type="submit">Preview</button>
              </form>
              <form method="post" action="/_enid/edit/publish" class="inline">
                ${controls(ctx.csrf, d.id)}<button type="submit" class="primary">Publish now</button>
              </form>
              <a class="button away" href="/_enid/edit/confirm?${q({ action: "discard" })}">Throw the draft away</a>
            </div>
            <p class="hint">
              Preview shows your site with the draft, in this browser only. To see the live site again,
              <a href="/_enid/preview/exit">leave the preview</a>.
            </p>
            ${exact(d.ops, warnings)}
          </div>`
      : extra.conflict
        ? html``
        : html`<div class="card">
            <p><strong>Nothing to publish.</strong> Visitors see your latest version.</p>
            <p>Change a page and save it. Your changes are listed here, ready to publish.</p>
            <a class="button primary" href="/_enid/edit">Choose a page to change</a>
          </div>`;
    const unpublished = extra.conflict
      ? html`<h2>Your changes that were not published</h2>
          <div class="card">
            ${lines(changeLines(extra.conflict.ops, { after: ctx.site.graph, registry: ctx.site.registry }))}
            ${
              extra.stuck
                ? html``
                : html`<form method="post" action="/_enid/edit/restart">
                    ${controls(ctx.csrf, d?.id ?? null)}${hidden("from", extra.conflict.id)}
                    <button type="submit" class="primary" autofocus>Start again from the live site</button>
                  </form>`
            }
            ${exact(extra.conflict.ops)}
          </div>`
      : html``;
    // Undo goes to the version the live one was made on, when that was live too and was not the empty start.
    const live = versions.find((v) => v.live);
    const before = live ? versions.find((v) => v.id === live.parent && !v.first) : undefined;
    const goBack = (version: string, label: string, aria: string) =>
      html`<a class="button" href="/_enid/edit/confirm?${q({ action: "rollback", version })}" aria-label="${aria}">${label}</a>`;
    const history = versionsNote
      ? html`<p>${versionsNote}</p>`
      : versions.length
        ? html`<p class="hint">Newest first. You can put any of these back. Nothing is deleted when you do.</p>
            <ul class="list">
              ${versions.map(
                (v) =>
                  html`<li>
                    <p>${v.live ? html`<strong>Live now</strong> · ` : html``}${time(v.at)}</p>
                    ${lines(v.said.slice(0, FIRST.changes))}
                    ${
                      v.said.length > FIRST.changes
                        ? html`<details>
                            <summary>Show ${words(v.said.length - FIRST.changes, "more change", "more changes")}</summary>
                            ${lines(v.said.slice(FIRST.changes))}
                          </details>`
                        : html``
                    }
                    ${
                      !v.live
                        ? goBack(v.id, "Put this version back", `Put this version back: ${dateWords(v.at)}`)
                        : before
                          ? goBack(before.id, "Undo this publish", `Undo this publish: put back the version of ${dateWords(before.at)}`)
                          : html``
                    }
                  </li>`,
              )}
            </ul>`
        : html`<p>Nothing has been published yet. After you publish, each version is listed here, and you can put one back.</p>`;
    const body = html`${waitingNote(ctx.drafts.waiting)}${draft}${unpublished}
      <h2>Published versions</h2>
      ${history}`;
    return render(ctx, { title: "Publish", nav: "publish", notice: doneNotice(url), bar: false }, body, extra);
  }

  /** A form's answers: what each is asked as, and what each choice is called. */
  interface Collection {
    name: string;
    label: string;
    fields: Readonly<Record<string, { label?: unknown; options?: unknown } | undefined>>;
  }

  async function leadsScreen(ctx: Ctx, url: URL) {
    const collections: Collection[] = [];
    for (const [, n] of ctx.site.graph) {
      if (n.type !== "collection") continue;
      const d = n.data as { name?: unknown; label?: unknown; fields?: unknown };
      if (typeof d.name === "string")
        collections.push({
          name: d.name,
          label: typeof d.label === "string" ? d.label : slotName(d.name),
          fields: (typeof d.fields === "object" && d.fields !== null ? d.fields : {}) as Collection["fields"],
        });
    }
    collections.sort((a, b) => (a.label < b.label ? -1 : 1));
    const chosen = collections.find((c) => c.name === url.searchParams.get("collection")) ?? collections[0];
    let list: Html = html``;
    let notice: Notice | undefined;
    let status = 200;
    if (!deps.records)
      notice = { kind: "error", text: "This site does not keep what visitors send. Ask whoever looks after your site to turn that on." };
    else if (chosen) {
      try {
        const { records } = await deps.records.list(projectId, ctx.by, { collection: chosen.name, limit: MOST_RECORDS });
        list = enquiries(records, chosen);
      } catch (e) {
        if (e instanceof PolicyDeniedError) {
          notice = { kind: "error", text: `Your account may not read what visitors sent (${e.reason}). Ask an owner for access.` };
          status = 403;
        } else if (e instanceof RecordsError) notice = { kind: "error", text: e.message };
        else throw e;
      }
    }
    const body = html` ${
      collections.length > 1
        ? html`<nav aria-label="Forms">
            <ul>
              ${collections.map((c) =>
                c === chosen
                  ? html`<li><a href="/_enid/edit/leads?${q({ collection: c.name })}" aria-current="page">${c.label}</a></li>`
                  : html`<li><a href="/_enid/edit/leads?${q({ collection: c.name })}">${c.label}</a></li>`,
              )}
            </ul>
          </nav>`
        : html``
    }
    ${
      chosen
        ? html`<h2>${chosen.label}</h2>
            ${list}`
        : html`<p>Your site has no forms yet, so there is nothing to read. When it has one, what visitors send shows here.</p>
            <p>Ask whoever looks after your site to add a contact form.</p>`
    }`;
    return render(ctx, { title: "Enquiries", nav: "leads", bar: false }, body, { notice, status });
  }

  function enquiries(records: readonly RecordView[], from: Collection): Html {
    if (!records.length)
      return html`<p>Nothing here yet. When a visitor sends “${from.label}”, it shows here.</p>
        <p>To check that it works, open your site and send one yourself.</p>`;
    const field = (k: string) => (Object.hasOwn(from.fields, k) ? from.fields[k] : undefined);
    const asked = (k: string) => {
      const label = field(k)?.label;
      return typeof label === "string" && label ? label : slotName(k);
    };
    const answer = (k: string, v: unknown): string => {
      if (v === undefined || v === null || v === "") return "";
      if (typeof v === "boolean") return v ? "Yes" : "No";
      const options = field(k)?.options;
      const option = Array.isArray(options) ? (options as { value?: unknown; label?: unknown }[]).find((o) => o?.value === v) : undefined;
      if (typeof option?.label === "string") return option.label;
      return clip(typeof v === "string" ? v : JSON.stringify(v), 2000);
    };
    // The form's own order, then anything else that was sent.
    const order = Object.keys(from.fields);
    const keysOf = (r: RecordView) => [...order.filter((k) => k in r.fields), ...Object.keys(r.fields).filter((k) => !order.includes(k))];
    const one = (r: RecordView) =>
      html`<li>
        <strong>${time(r.createdAt)}</strong>
        <dl>
          ${
            r.customer
              ? html`<dt>Customer</dt>
                  <dd>${answer("", r.customer)}</dd>`
              : html``
          }
          ${keysOf(r).flatMap((k) => {
            const said = answer(k, r.fields[k]);
            return said
              ? [
                  html`<dt>${asked(k)}</dt>
                    <dd>${said}</dd>`,
                ]
              : [];
          })}
        </dl>
      </li>`;
    const [first, rest] = [records.slice(0, FIRST.records), records.slice(FIRST.records)];
    return html`<div class="visitor">
      <p class="hint">
        Submitted by visitors, in their own words. Newest
        first.${records.length >= MOST_RECORDS ? ` Only the newest ${MOST_RECORDS} are shown.` : ""}
      </p>
      ${
        records.some((r) => r.personal === "withheld")
          ? html`<p class="warn">Names and contact details are hidden, because your account may not read them. Ask an owner for access.</p>`
          : html``
      }
      ${
        records.some((r) => r.personal === "unreadable")
          ? html`<p class="warn">
              Some names and contact details cannot be opened: the key that locked them is missing. Ask whoever looks after your site.
            </p>`
          : html``
      }
      <ul class="list">
        ${first.map(one)}
      </ul>
      ${
        rest.length
          ? html`<details>
              <summary>Show ${rest.length} older</summary>
              <ul class="list">
                ${rest.map(one)}
              </ul>
            </details>`
          : html``
      }
    </div>`;
  }

  function confirmScreen(ctx: Ctx, url: URL) {
    const action = url.searchParams.get("action");
    const yes = (verb: string, label: string, no: string, fields: Html, danger = true) =>
      html`<form method="post" action="/_enid/edit/${verb}" class="card">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${fields}
        <div class="row">
          <button type="submit" class="${danger ? "danger" : "primary"}" autofocus>${label}</button
          ><a
            class="button"
            href="${url.searchParams.get("page") ? `/_enid/edit/page?${q({ id: url.searchParams.get("page") ?? "" })}` : action === "rollback" || action === "discard" ? "/_enid/edit/publish" : "/_enid/edit"}"
            >${no}</a
          >
        </div>
      </form>`;
    const missing = () =>
      message(ctx.request, 404, "Not found", "There is nothing to confirm here. It may already be done.", {
        href: "/_enid/edit",
        label: "Your pages",
      });
    if (action === "delete-page") {
      const p = findPage(ctx, url.searchParams.get("page"));
      if (!p || p.paths.includes("/")) return missing();
      return render(
        ctx,
        { title: `Delete “${pageTitle(p)}”?`, nav: "pages", bar: false },
        html`<p>
            The page${p.paths.length ? ` at ${p.paths.join(", ")}` : ""} is taken out of your draft. Visitors still see it until you
            publish.
          </p>
          <p>
            If your account is an editor, an owner or admin has to approve this first. After it is published, you can still undo it on the
            Publish page.
          </p>
          ${yes("page-delete", "Yes, delete the page", "No, keep the page", hidden("page", p.id))}`,
      );
    }
    if (action === "remove") {
      const p = findPage(ctx, url.searchParams.get("page"));
      const id = url.searchParams.get("id");
      const at = p && id && ID.test(id) ? locate(p.slots, id) : null;
      if (!p || !at) return missing();
      const text = summary(ctx, at.inst);
      const name = nameIn(ctx, at.inst);
      return render(
        ctx,
        { title: `Remove ${name}?`, nav: "pages", bar: false },
        html`<p>
            ${text ? `“${text}”` : "It"} is taken off
            “${pageTitle(p)}”${at.inst.slots && Object.values(at.inst.slots).some((l) => l.length) ? ", with everything inside it" : ""}.
            Visitors still see it until you publish.
          </p>
          ${yes("section-remove", "Yes, remove it", "No, keep it", html`${hidden("page", p.id)}${hidden("id", at.inst.id)}`)}`,
      );
    }
    if (action === "discard") {
      const d = ctx.drafts.current;
      if (!d) return missing();
      return render(
        ctx,
        { title: "Throw your draft away?", nav: "publish", bar: false },
        html`<p>These changes are lost. You cannot get them back. The live site does not change.</p>
          <ul class="changes">
            ${changeLines(d.ops, known(ctx)).map((l) => html`<li>${clip(l, 300)}</li>`)}
          </ul>
          ${yes("discard", "Yes, throw it away", "No, keep my draft", html``)}`,
      );
    }
    if (action === "rollback") {
      const v = url.searchParams.get("version");
      if (!v || !ID.test(v)) return missing();
      return render(
        ctx,
        { title: "Put this version back?", nav: "publish", bar: false },
        html`<p>Visitors see the version you chose straight away, in place of the one that is live now.</p>
          <p>Nothing is deleted, so you can switch again.</p>
          ${yes("rollback", "Yes, put it back", "No, keep the site as it is", html`${hidden("version", v)}`, false)}`,
      );
    }
    return missing();
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Posts                                                                                    */
  /* ---------------------------------------------------------------------------------------- */

  interface Posted {
    fields: URLSearchParams;
    files: Map<string, Uint8Array>;
  }

  /** The body as fields (and files, for a multipart post), each key once; or the response that refuses it. */
  async function readForm(request: Request, allowFiles: boolean): Promise<Posted | Response> {
    const type = (request.headers.get("content-type") ?? "").toLowerCase();
    const isMultipart = type.startsWith("multipart/form-data");
    if (!isMultipart && !type.startsWith("application/x-www-form-urlencoded"))
      return message(request, 415, "Site editor", "Send the form from the site editor's page.");
    if (isMultipart && !allowFiles) return message(request, 415, "Site editor", "This form does not take files. Use the page's own form.");
    const raw = await deps.readCapped(request, isMultipart ? UPLOAD_MAX : FORM_MAX);
    if (!raw)
      return message(
        request,
        413,
        "Site editor",
        isMultipart ? `That upload is too large. An image is at most ${MAX_BLOB_BYTES / 1024 / 1024} MB.` : "That form is too large.",
      );
    const fields = new URLSearchParams();
    const files = new Map<string, Uint8Array>();
    const seen: string[] = [];
    if (isMultipart) {
      let data: FormData;
      try {
        // readCapped joins the chunks into a new buffer, so it is backed by an ArrayBuffer.
        data = await new Response(raw as Uint8Array<ArrayBuffer>, {
          headers: { "content-type": request.headers.get("content-type") ?? "" },
        }).formData();
      } catch {
        return message(request, 400, "Site editor", "That form could not be read. Send it again from the page.");
      }
      for (const [k, v] of data.entries()) {
        seen.push(k);
        if (typeof v === "string") fields.append(k, v);
        else if (v.size > 0) files.set(k, new Uint8Array(await v.arrayBuffer()));
      }
    } else {
      for (const [k, v] of new URLSearchParams(new TextDecoder().decode(raw))) {
        seen.push(k);
        fields.append(k, v);
      }
    }
    if (new Set(seen).size !== seen.length)
      return message(request, 400, "Site editor", "Each field is sent once. Send the form again from the page.");
    return { fields, files };
  }

  const keysOnly = (posted: Posted, allowed: readonly string[]) => {
    const all = [...posted.fields.keys(), ...posted.files.keys()];
    return all.every((k) => allowed.includes(k));
  };
  const BASE_KEYS = ["csrf", "draft"];

  /** POST /_enid/edit/<verb>. */
  async function post(request: Request, rest: readonly string[]): Promise<Response> {
    const [verb, ...more] = rest;
    const verbs = [
      "page-save",
      "page-new",
      "page-delete",
      "section-save",
      "section-add",
      "section-move",
      "section-remove",
      "theme-save",
      "preview",
      "publish",
      "discard",
      "restart",
      "rollback",
      "ask",
    ];
    if (!verb || more.length || !verbs.includes(verb))
      return message(request, 404, "Site editor", "Use the buttons on the site editor's pages.", {
        href: "/_enid/edit",
        label: "Site editor",
      });
    const posted = await readForm(request, verb === "section-save" || verb === "section-add");
    if (posted instanceof Response) return posted;
    const checked = checkFormToken(request, posted.fields.get("csrf"), { allowedOrigins: deps.allowedOrigins });
    if (!checked.ok) return message(request, 403, "Site editor", checked.message);
    const ctx = await load(request);
    if (ctx instanceof Response) return ctx;
    const f = posted.fields;
    const url = new URL(request.url);
    // A form made against a draft another tab has since replaced would lose that tab's edits.
    const draftNow = ctx.drafts.current?.id ?? "none";
    const stale = verb !== "ask" && verb !== "rollback" && f.get("draft") !== draftNow;
    const staleNotice: Notice = { kind: "error", text: STALE_TEXT };
    const strict = (allowed: readonly string[]) =>
      keysOnly(posted, [...BASE_KEYS, ...allowed])
        ? null
        : message(
            request,
            400,
            "Site editor",
            `This form sends ${[...BASE_KEYS, ...allowed].join(", ")} and nothing else. Use the page's own form.`,
          );

    switch (verb) {
      case "page-save": {
        const bad = strict(["page", "title", "description", "path", "redirect"]);
        if (bad) return bad;
        const p = findPage(ctx, f.get("page"));
        if (!p) return pageScreen(ctx, url, { status: 404, notice: { kind: "error", text: "That page is not on your site any more." } });
        const again = (extra: Extra) => pageScreen(ctx, url, { ...extra, posted: f });
        if (stale) return again({ status: 409, notice: staleNotice });
        const title = (f.get("title") ?? "").trim();
        const description = (f.get("description") ?? "").replace(/\r\n?/g, "\n").trim();
        const errors: FieldError[] = [];
        if (!title || title.length > 200)
          errors.push({ field: "title", label: "Page name", text: "Enter a name of at most 200 characters." });
        if (description.length > 500)
          errors.push({ field: "description", label: "Search description", text: "Use at most 500 characters." });
        const oldPath = p.paths[0] ?? "";
        /** Where the redirect at a path leads, or null when there is none. */
        const redirectTo = (path: string): unknown =>
          ctx.site.graph.get(`${REDIRECT_PREFIX}${path}`)?.type === "redirect"
            ? ((ctx.site.graph.get(`${REDIRECT_PREFIX}${path}`)?.data as { to?: unknown }).to ?? null)
            : null;
        const rawPath = f.get("path");
        const newPath = rawPath === null || oldPath === "/" || !oldPath ? oldPath : normalizePath(rawPath.trim());
        if (newPath === null)
          errors.push({ field: "path", label: "Web address", text: "Start with / and use only letters, numbers, - and /, like /about." });
        else if (
          newPath !== oldPath &&
          (ctx.site.graph.has(routeId(newPath)) || (redirectTo(newPath) !== null && redirectTo(newPath) !== oldPath))
        )
          errors.push({ field: "path", label: "Web address", text: `${newPath} is already used on your site. Choose another address.` });
        if (errors.length) return again({ status: 400, errors });
        const node = ctx.site.graph.get(p.id)?.data as {
          title?: unknown;
          description?: unknown;
          seo?: { title?: unknown; description?: unknown };
        };
        const ops: Operation[] = [];
        if (title !== p.title) ops.push({ op: "setField", nodeId: p.id, path: ["title"], value: title });
        if (description !== p.description) ops.push({ op: "setField", nodeId: p.id, path: ["description"], value: description });
        // A search title or description that only repeated the page's follows it, or goes when the new one is too long for it.
        if (node.seo) {
          const seo: Record<string, unknown> = { ...node.seo };
          const follow = (key: "title" | "description", old: string, now: string, max: number) => {
            if (now === old || seo[key] !== old) return false;
            // Left undefined, the key is dropped when the object is sent as JSON below.
            seo[key] = now && now.length <= max ? now : undefined;
            return true;
          };
          const t = follow("title", p.title, title, SEO_TITLE_MAX);
          const d = follow("description", p.description, description, SEO_DESCRIPTION_MAX);
          if (t || d)
            ops.push({
              op: "setField",
              nodeId: p.id,
              path: ["seo"],
              value: Object.fromEntries(Object.entries(seo).filter(([, v]) => v !== undefined)) as JsonObject,
            });
        }
        if (newPath && newPath !== oldPath) {
          const draftOps = ctx.drafts.current?.ops ?? [];
          const madeHere = (id: string) => draftOps.some((o) => o.op === "createNode" && o.nodeId === id);
          ops.push({ op: "deleteNode", nodeId: routeId(oldPath) });
          // Back to a path this page had: the redirect from it to here goes, and the path is the page's again.
          if (redirectTo(newPath) === oldPath) ops.push({ op: "deleteNode", nodeId: `${REDIRECT_PREFIX}${newPath}` });
          ops.push({ op: "createNode", nodeId: routeId(newPath), type: "route", data: { page: p.id } });
          // No redirect from a path that was never published.
          if (f.get("redirect") === "true" && !madeHere(routeId(oldPath)))
            ops.push({
              op: "createNode",
              nodeId: `${REDIRECT_PREFIX}${oldPath}`,
              type: "redirect",
              data: { to: newPath, permanent: true },
            });
          // Redirects that led to the old path lead to the new one, so none ends at a page that is gone.
          for (const [id, n] of ctx.site.graph)
            if (n.type === "redirect" && id !== `${REDIRECT_PREFIX}${newPath}` && (n.data as { to?: unknown }).to === oldPath)
              ops.push({ op: "setField", nodeId: id, path: ["to"], value: newPath });
        }
        if (!ops.length) return redirect(`/_enid/edit/page?${q({ id: p.id })}&done=unchanged`);
        return afterSave(await save(ctx, ops, `page settings of ${p.id}`), `/_enid/edit/page?${q({ id: p.id })}`, again, f);
      }

      case "page-new": {
        const bad = strict(["title", "path", "template"]);
        if (bad) return bad;
        const again = (extra: Extra) => newPageScreen(ctx, { ...extra, posted: f });
        if (stale) return again({ status: 409, notice: staleNotice });
        const title = (f.get("title") ?? "").trim();
        const path = normalizePath((f.get("path") ?? "").trim());
        const template = f.get("template") ?? "";
        const errors: FieldError[] = [];
        if (!title || title.length > 200)
          errors.push({ field: "title", label: "Page name", text: "Enter a name of at most 200 characters." });
        if (!path)
          errors.push({ field: "path", label: "Web address", text: "Start with / and use only letters, numbers, - and /, like /about." });
        else if (ctx.site.graph.has(routeId(path)) || ctx.site.graph.has(`${REDIRECT_PREFIX}${path}`))
          errors.push({ field: "path", label: "Web address", text: `${path} is already used on your site. Choose another address.` });
        const home = ctx.pages.find((p) => p.paths.includes("/")) ?? ctx.pages[0];
        let main: readonly Instance[] | null = null;
        let frame: Record<string, readonly Instance[]> = {};
        if (home) frame = Object.fromEntries(Object.entries(home.slots).filter(([k]) => k !== "main"));
        if (template === "blank")
          main = [{ id: "heading", component: "text@1", props: { text: title || "New page", as: "h1", size: "2xl", weight: "bold" } }];
        else if (template.startsWith("t:")) main = deps.pageTemplates?.find((t) => `t:${t.id}` === template)?.main ?? null;
        else if (template.startsWith("copy:")) {
          const src = findPage(ctx, template.slice(5));
          if (src) {
            main = src.slots.main ?? [];
            frame = Object.fromEntries(Object.entries(src.slots).filter(([k]) => k !== "main"));
          }
        }
        if (!main) errors.push({ field: "template", label: "Start from", text: "Choose what the page starts from." });
        if (errors.length || !path || !main) return again({ status: 400, errors });
        const taken = nodeIds(ctx.site.graph);
        const slug = path === "/" ? "page" : path.slice(1).replace(/\//g, "-");
        const pageId = ID.test(slug) && !taken.has(slug) ? slug : freshId(slug, taken);
        const ids = new Set<string>();
        const slots: Record<string, Instance[]> = {};
        for (const [k, list] of Object.entries(frame)) slots[k] = withFreshIds(list, ids);
        slots.main = withFreshIds(main, ids);
        const ops: Operation[] = [
          {
            op: "createNode",
            nodeId: pageId,
            type: "page",
            data: { title, ...(title.length <= SEO_TITLE_MAX ? { seo: { title } } : {}), slots } as unknown as JsonObject,
          },
          { op: "createNode", nodeId: routeId(path), type: "route", data: { page: pageId } },
        ];
        return afterSave(await save(ctx, ops, `new page ${path}`), `/_enid/edit/page?${q({ id: pageId })}`, again, f);
      }

      case "page-delete": {
        const bad = strict(["page"]);
        if (bad) return bad;
        const p = findPage(ctx, f.get("page"));
        if (!p) return homeScreen(ctx, { status: 404, notice: { kind: "error", text: "That page is not on your site any more." } });
        if (p.paths.includes("/"))
          return homeScreen(ctx, {
            status: 400,
            notice: { kind: "error", text: "Your home page cannot be deleted: it is what visitors see first." },
          });
        if (stale) return homeScreen(ctx, { status: 409, notice: staleNotice });
        const ops: Operation[] = [
          ...p.paths.map((path): Operation => ({ op: "deleteNode", nodeId: routeId(path) })),
          { op: "deleteNode", nodeId: p.id },
        ];
        return afterSave(await save(ctx, ops, `delete page ${p.id}`), "/_enid/edit", (extra) => homeScreen(ctx, extra));
      }

      case "section-save": {
        const p = findPage(ctx, f.get("page"));
        const id = f.get("id") ?? "";
        const at = p && ID.test(id) ? locate(p.slots, id) : null;
        const def = at ? siteDef(ctx, at.inst.component) : null;
        if (!p || !at || !def)
          return message(request, 404, "Section not found", "That section is not on this page any more.", {
            href: "/_enid/edit",
            label: "Your pages",
          });
        const fields = fieldsOf(def);
        const bad = strict(["page", "id", ...editable(fields)]);
        if (bad) return bad;
        const again = (extra: Extra) => sectionScreen(ctx, url, { ...extra, posted: f });
        if (stale) return again({ status: 409, notice: staleNotice });
        // The form is checked before anything is uploaded, so a refused form stores no image.
        const first = parseProps(def, fields, pendingUploads(fields, posted), at.inst.props as Record<string, unknown>);
        if (Object.keys(first.errors).length) return again({ status: 400, errors: propErrors(fields, first.errors) });
        const uploaded = await uploadImages(ctx, fields, posted);
        if ("error" in uploaded) return again({ status: uploaded.status, errors: [uploaded.error] });
        const parsed = parseProps(def, fields, f, at.inst.props as Record<string, unknown>);
        if (Object.keys(parsed.errors).length) return again({ status: 400, errors: propErrors(fields, parsed.errors) });
        const before = at.inst.props as Record<string, unknown>;
        const after = parsed.props;
        const cleared = Object.keys(before).filter((k) => !(k in after));
        const ops: Operation[] = [...uploaded.ops];
        if (cleared.length) {
          // The contract has no "remove prop": the instance is replaced where it stands, with its items.
          ops.push({ op: "removeInstance", nodeId: p.id, instanceId: at.inst.id });
          ops.push({
            op: "addInstance",
            nodeId: p.id,
            parentId: at.parent?.id ?? null,
            slot: at.slot,
            index: at.index,
            instance: { ...at.inst, props: after as JsonObject },
          });
        } else {
          for (const [k, v] of Object.entries(after))
            if (!jsonEqual(v as Json, before[k] as Json))
              ops.push({ op: "setProp", nodeId: p.id, instanceId: at.inst.id, prop: k, value: v });
        }
        const back = `/_enid/edit/section?${q({ page: p.id, id: at.inst.id })}`;
        if (!ops.length) return redirect(`${back}&done=unchanged`);
        return afterSave(await save(ctx, ops, `${shortName(at.inst.component)} on ${p.id}`), back, again, f);
      }

      case "section-add": {
        const place = placeOf(ctx, f);
        const ref = f.get("component") ?? "";
        const chosen = place ? addable(ctx).find((a) => a.ref === ref) : undefined;
        if (!place || !chosen)
          return message(request, 404, "Not found", "That cannot be added there. Start again from the page.", {
            href: "/_enid/edit",
            label: "Your pages",
          });
        const fields = fieldsOf(chosen.def);
        const bad = strict(["page", "slot", "parent", "component", ...editable(fields)]);
        if (bad) return bad;
        const again = (extra: Extra) => addScreen(ctx, url, { ...extra, posted: f });
        if (stale) return again({ status: 409, notice: staleNotice });
        const first = parseProps(chosen.def, fields, pendingUploads(fields, posted), {});
        if (Object.keys(first.errors).length) return again({ status: 400, errors: propErrors(fields, first.errors) });
        const uploaded = await uploadImages(ctx, fields, posted);
        if ("error" in uploaded) return again({ status: uploaded.status, errors: [uploaded.error] });
        const parsed = parseProps(chosen.def, fields, f, {});
        if (Object.keys(parsed.errors).length) return again({ status: 400, errors: propErrors(fields, parsed.errors) });
        const instance: Instance = { id: freshId(shortName(ref), idsIn(place.p.slots)), component: ref, props: parsed.props as JsonObject };
        const ops: Operation[] = [
          ...uploaded.ops,
          {
            op: "addInstance",
            nodeId: place.p.id,
            parentId: place.parent?.id ?? null,
            slot: place.slot,
            index: place.list.length,
            instance,
          },
        ];
        const next = place.parent
          ? `/_enid/edit/section?${q({ page: place.p.id, id: place.parent.id })}`
          : `/_enid/edit/page?${q({ id: place.p.id })}`;
        return afterSave(await save(ctx, ops, `add ${shortName(ref)} to ${place.p.id}`), next, again, f);
      }

      case "section-move":
      case "section-remove": {
        const bad = strict(verb === "section-move" ? ["page", "id", "dir", "back"] : ["page", "id"]);
        if (bad) return bad;
        const p = findPage(ctx, f.get("page"));
        const id = f.get("id") ?? "";
        const at = p && ID.test(id) ? locate(p.slots, id) : null;
        if (!p || !at)
          return message(request, 404, "Section not found", "That section is not on this page any more.", {
            href: "/_enid/edit",
            label: "Your pages",
          });
        const parentBack = at.parent ? `/_enid/edit/section?${q({ page: p.id, id: at.parent.id })}` : `/_enid/edit/page?${q({ id: p.id })}`;
        const again = (extra: Extra) =>
          at.parent ? sectionScreen(ctx, new URL(parentBack, url), extra) : pageScreen(ctx, new URL(parentBack, url), extra);
        if (stale) return again({ status: 409, notice: staleNotice });
        if (verb === "section-remove")
          return afterSave(
            await save(
              ctx,
              [{ op: "removeInstance", nodeId: p.id, instanceId: at.inst.id }],
              `remove ${shortName(at.inst.component)} from ${p.id}`,
            ),
            parentBack,
            again,
          );
        const dir = f.get("dir");
        const siblings = at.parent ? (at.parent.slots?.[at.slot] ?? []) : (p.slots[at.slot] ?? []);
        const index = dir === "up" ? at.index - 1 : dir === "down" ? at.index + 1 : -1;
        if (index < 0 || index >= siblings.length)
          return again({ status: 400, notice: { kind: "error", text: "It cannot move further that way." } });
        // Back to the screen the button was on: an editor page or section screen, nothing else.
        const r = await save(
          ctx,
          [{ op: "moveInstance", nodeId: p.id, instanceId: at.inst.id, parentId: at.parent?.id ?? null, slot: at.slot, index }],
          `move ${shortName(at.inst.component)} on ${p.id}`,
        );
        return afterSave(r, safeBack(f.get("back") ?? "", parentBack), again);
      }

      case "theme-save": {
        const bad = strict([...COLOR_KEYS.map((k) => `color.${k}`), "font.body", "font.heading"]);
        if (bad) return bad;
        const again = (extra: Extra) => themeScreen(ctx, url, { ...extra, posted: f });
        if (stale) return again({ status: 409, notice: staleNotice });
        const found = themeNode(ctx.site.graph);
        const theme = resolveTheme(found?.[1] ?? {});
        const errors: FieldError[] = [];
        const color: Record<string, string> = {};
        for (const k of COLOR_KEYS) {
          const v = (f.get(`color.${k}`) ?? "").toLowerCase();
          if (!/^#[0-9a-f]{6}$/.test(v)) errors.push({ field: `color-${k}`, label: COLORS[k][0], text: "Use a colour like #1a73e8." });
          else if (v !== theme.color[k].toLowerCase()) color[k] = v;
        }
        const font: Record<string, string> = {};
        for (const k of ["body", "heading"] as const) {
          const v = f.get(`font.${k}`) ?? "";
          if (!(FONT_NAMES as readonly string[]).includes(v))
            errors.push({ field: `font-${k}`, label: FONT_FOR[k], text: `Choose one of ${FONT_NAMES.map(fontLabel).join(", ")}.` });
          else if (v !== theme.font[k]) font[k] = v;
        }
        if (errors.length) return again({ status: 400, errors });
        if (!Object.keys(color).length && !Object.keys(font).length) return redirect("/_enid/edit/theme?done=unchanged");
        const tokens = ((found?.[1] as { tokens?: Record<string, unknown> } | undefined)?.tokens ?? {}) as Record<
          string,
          Record<string, unknown> | unknown
        >;
        const ops: Operation[] = [];
        if (!found)
          ops.push({
            op: "createNode",
            nodeId: "theme",
            type: "theme",
            data: { tokens: { ...(Object.keys(color).length ? { color } : {}), ...(Object.keys(font).length ? { font } : {}) } },
          });
        else {
          if (Object.keys(color).length)
            ops.push({
              op: "setField",
              nodeId: found[0],
              path: ["tokens", "color"],
              value: { ...((tokens.color as JsonObject | undefined) ?? {}), ...color },
            });
          if (Object.keys(font).length)
            ops.push({
              op: "setField",
              nodeId: found[0],
              path: ["tokens", "font"],
              value: { ...((tokens.font as JsonObject | undefined) ?? {}), ...font },
            });
        }
        return afterSave(await save(ctx, ops, "theme"), "/_enid/edit/theme", again, f);
      }

      case "preview": {
        const bad = strict(["path"]);
        if (bad) return bad;
        const d = ctx.drafts.current;
        if (stale || !d)
          return publishScreen(ctx, url, {
            status: 409,
            notice: d ? staleNotice : { kind: "error", text: "There is nothing to preview: you have no unpublished changes." },
          });
        try {
          const { version } = await (deps.changeSets as ChangeSetService).preview(projectId, d.id, ctx.by);
          const path = normalizePath(f.get("path") ?? "/") ?? "/";
          return redirect(`/_enid/preview?${q({ version, path })}`);
        } catch (e) {
          if (e instanceof PolicyDeniedError)
            return publishScreen(ctx, url, { status: 403, notice: { kind: "error", text: refusal(request, e) } });
          if (e instanceof ChangeSetError) return publishScreen(ctx, url, { status: 409, notice: { kind: "error", text: e.message } });
          throw e;
        }
      }

      case "publish": {
        const bad = strict([]);
        if (bad) return bad;
        const d = ctx.drafts.current;
        if (stale || !d)
          return publishScreen(ctx, url, {
            status: 409,
            notice: d ? staleNotice : { kind: "error", text: "There is nothing to publish: you have no unpublished changes." },
          });
        try {
          const r = await (deps.changeSets as ChangeSetService).publishAs(projectId, d.id, deps.env, ctx.by);
          if (r.status === "published") return redirect("/_enid/edit/publish?done=published");
          const text =
            r.status === "conflict"
              ? "Someone published a change to the same part of the site after you started, so your changes were not published. They are not lost: they are listed below. Press the button under them to put them on top of the site as it is now. Then check them and publish."
              : r.status === "invalid"
                ? `Nothing was published: your changes no longer fit the site. ${r.findings[0]?.message ?? ""} Throw the draft away and make them again.`
                : r.status === "awaiting_approval"
                  ? `Nothing was published yet: this needs approval first (${r.reason}). An owner or admin approves it on the Approvals page.`
                  : "Nothing was published yet: another publish is running. Your draft is safe. Try again in a moment.";
          if (r.status === "conflict") {
            // The conflicted change set is closed: show the screen without it as the draft.
            const after = await load(request);
            if (after instanceof Response) return after;
            return publishScreen(after, url, { status: 409, notice: { kind: "error", text }, conflict: d });
          }
          return publishScreen(ctx, url, { status: 409, notice: { kind: "error", text } });
        } catch (e) {
          if (e instanceof PolicyDeniedError)
            return publishScreen(ctx, url, { status: 403, notice: { kind: "error", text: refusal(request, e) } });
          if (e instanceof ChangeSetError) return publishScreen(ctx, url, { status: 409, notice: { kind: "error", text: e.message } });
          throw e;
        }
      }

      case "restart": {
        const bad = strict(["from"]);
        if (bad) return bad;
        if (stale) return publishScreen(ctx, url, { status: 409, notice: staleNotice });
        if (ctx.drafts.current)
          return publishScreen(ctx, url, {
            status: 409,
            notice: { kind: "error", text: "You have a newer draft. Publish it or throw it away first, then start again." },
          });
        const from = f.get("from") ?? "";
        let old: ChangeSetRecord | null = null;
        try {
          old = ID.test(from) ? await (deps.changeSets as ChangeSetService).get(projectId, from, ctx.by) : null;
        } catch (e) {
          if (!(e instanceof ChangeSetError)) throw e;
        }
        // Only the person's own editor changes that hit a conflict.
        if (
          !old ||
          old.status !== "conflict" ||
          old.actor.type !== ctx.by.type ||
          old.actor.id !== ctx.by.id ||
          !old.intent.startsWith(DRAFT_PREFIX)
        )
          return publishScreen(ctx, url, {
            status: 404,
            notice: { kind: "error", text: "There are no changes of yours to start again with." },
          });
        // Carried to the live version as a publish would be. Proposed there as they are, the
        // operations would remove work published since, or land in another place, with no conflict.
        const { nodes } = await (deps.graph as GraphService).nodes(projectId, ctx.by, { version: old.baseVersion });
        const made: Graph = new Map(nodes.map((n) => [n.id, { type: n.type, data: n.data }]));
        const carried = rebaseOperations(made, ctx.site.graph, old.ops);
        if (!carried.ok)
          return publishScreen(ctx, url, {
            status: 409,
            notice: {
              kind: "error",
              text: `These changes no longer fit the site as it is now. ${carried.finding.message} Nothing was changed. Make the changes you still want again, on the pages as they are now.`,
            },
            conflict: old,
            stuck: true,
          });
        const r = await save(ctx, carried.ops, "proposed again against the live site", ctx.site.base);
        if (r.kind === "saved") return redirect(`/_enid/edit/publish?done=${r.status === "approved" ? "restarted" : "waiting"}`);
        return afterSave(r, "/_enid/edit/publish", (extra) => publishScreen(ctx, url, { ...extra, conflict: old ?? undefined }));
      }

      case "discard": {
        const bad = strict([]);
        if (bad) return bad;
        const d = ctx.drafts.current;
        if (stale || !d) return publishScreen(ctx, url, { status: 409, notice: staleNotice });
        try {
          await (deps.changeSets as ChangeSetService).reject(projectId, d.id, ctx.by, {
            reason: "Discarded in the site editor.",
            kind: "not_now",
          });
          await retire(ctx, ctx.drafts.stale, "Discarded in the site editor.");
        } catch (e) {
          if (e instanceof PolicyDeniedError)
            return publishScreen(ctx, url, { status: 403, notice: { kind: "error", text: refusal(request, e) } });
          if (e instanceof ChangeSetError) return publishScreen(ctx, url, { status: 409, notice: { kind: "error", text: e.message } });
          throw e;
        }
        return redirect("/_enid/edit/publish?done=discarded");
      }

      case "rollback": {
        const bad = strict(["version"]);
        if (bad) return bad;
        const version = f.get("version") ?? "";
        if (!deps.versions || !ID.test(version))
          return publishScreen(ctx, url, {
            status: 404,
            notice: { kind: "error", text: "That version is not in the list any more, so nothing was changed. Choose another one below." },
          });
        try {
          await deps.versions.rollback(projectId, deps.env, version, ctx.by);
        } catch (e) {
          if (e instanceof PolicyDeniedError)
            return publishScreen(ctx, url, { status: 403, notice: { kind: "error", text: refusal(request, e) } });
          if (e instanceof ChangeSetError) return publishScreen(ctx, url, { status: 409, notice: { kind: "error", text: e.message } });
          throw e;
        }
        return redirect("/_enid/edit/publish?done=rolled-back");
      }

      case "ask": {
        const bad = strict(["task", "dryRun"]);
        if (bad) return bad;
        if (!deps.siteManager)
          return homeScreen(ctx, {
            status: 404,
            notice: { kind: "error", text: "This site has no Site Manager to ask. Nothing was sent." },
          });
        try {
          const r = await deps.siteManager.ask(ctx.by, { task: f.get("task") ?? "", dryRun: f.get("dryRun") === "true" });
          return homeScreen(ctx, {
            notice: {
              kind: "done",
              text: r.dryRun
                ? `Practice started. It changes nothing and sends nothing to Approvals. Whoever looks after your site can read what it would have suggested, with this number: ${r.runId}.`
                : `The Site Manager has started. What it suggests waits on the Approvals page; nothing goes live without approval. Its number, if you need help with it: ${r.runId}.`,
            },
          });
        } catch (e) {
          if (e instanceof AskError)
            return homeScreen(ctx, {
              status: e.code === "ask.denied" ? 403 : e.code === "ask.input" ? 400 : 409,
              notice: { kind: "error", text: e.message },
            });
          throw e;
        }
      }
    }
    return message(request, 404, "Site editor", "Use the buttons on the site editor's pages.");
  }

  /** The keys a component's form may post: its editable props, and a file for each image. */
  function editable(fields: readonly FieldSpec[]): string[] {
    return fields.flatMap((x) =>
      x.kind === "unsupported" ? [] : x.kind === "image" && deps.uploads ? [fieldName(x.name), `f.${x.name}`] : [fieldName(x.name)],
    );
  }
  const propErrors = (fields: readonly FieldSpec[], errors: Record<string, string>): FieldError[] =>
    Object.entries(errors).map(([k, text]) => {
      const spec = fields.find((x) => x.name === k);
      return spec ? { field: k, label: spec.label, text } : { field: "", label: "", text };
    });
  const safeBack = (back: string, fallback: string) =>
    /^\/_enid\/edit\/(page|section)\?[A-Za-z0-9=&%._~-]*$/.test(back) ? back : fallback;

  /** Each image file posted, uploaded through the upload service: its address goes in the field, its asset node in the change. */
  /** The form's fields with each image that comes as a file standing in as a same-site address, to check the rest first. */
  function pendingUploads(fields: readonly FieldSpec[], posted: Posted): URLSearchParams {
    const out = new URLSearchParams(posted.fields);
    for (const x of fields)
      if (x.kind === "image" && deps.uploads && posted.files.get(`f.${x.name}`)) out.set(fieldName(x.name), "/_enid/assets/pending.png");
    return out;
  }

  async function uploadImages(
    ctx: Ctx,
    fields: readonly FieldSpec[],
    posted: Posted,
  ): Promise<{ ops: Operation[] } | { error: FieldError; status: number }> {
    const ops: Operation[] = [];
    for (const x of fields) {
      if (x.kind !== "image") continue;
      const bytes = posted.files.get(`f.${x.name}`);
      if (!bytes || !deps.uploads) continue;
      try {
        const r = await deps.uploads.upload(projectId, ctx.by, bytes);
        posted.fields.set(fieldName(x.name), r.url);
        if (!ctx.site.graph.has(r.asset.nodeId) && !ops.some((o) => o.op === "createNode" && o.nodeId === r.asset.nodeId))
          ops.push(r.asset);
      } catch (e) {
        if (e instanceof UploadError) return { error: { field: x.name, label: x.label, text: e.message }, status: e.status };
        if (e instanceof PolicyDeniedError) return { error: { field: x.name, label: x.label, text: refusal(ctx.request, e) }, status: 403 };
        throw e;
      }
    }
    return { ops };
  }

  /** GET /_enid/edit[/<screen>]. */
  async function get(request: Request, rest: readonly string[]): Promise<Response> {
    const [screen, ...more] = rest;
    if (more.length)
      return message(request, 404, "Not found", "There is no such page in the site editor.", { href: "/_enid/edit", label: "Site editor" });
    const ctx = await load(request);
    if (ctx instanceof Response) return ctx;
    const url = new URL(request.url);
    switch (screen) {
      case undefined:
        return homeScreen(ctx);
      case "page":
        return pageScreen(ctx, url);
      case "section":
        return sectionScreen(ctx, url);
      case "add":
        return addScreen(ctx, url);
      case "new-page":
        return newPageScreen(ctx);
      case "theme":
        return themeScreen(ctx, url);
      case "publish":
        return publishScreen(ctx, url);
      case "leads":
        return leadsScreen(ctx, url);
      case "confirm":
        return confirmScreen(ctx, url);
      default:
        return message(request, 404, "Not found", "There is no such page in the site editor.", {
          href: "/_enid/edit",
          label: "Site editor",
        });
    }
  }

  return { get, post };
}

export type Editor = ReturnType<typeof createEditor>;
