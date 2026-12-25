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
import { fieldName, fieldsOf, parseProps, type FieldSpec } from "./editor-forms";
import {
  controls,
  editorHeaders,
  fieldHtml,
  hidden,
  html,
  messagePage,
  pathList,
  shell,
  type DraftBar,
  type FieldError,
  type Html,
  type Notice,
  type Shell,
} from "./editor-render";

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
const SLOT_ORDER = ["header", "main", "footer"];
const SLOT_LABELS: Readonly<Record<string, string>> = { header: "Header", main: "Main content", footer: "Footer" };
const SUMMARY_PROPS = ["headline", "heading", "title", "label", "question", "name", "text"];
const FORM_MAX = 256 * 1024;
/** The longest search title a page's seo may hold (the page schema's own limit). */
const SEO_TITLE_MAX = 70;
const SEO_DESCRIPTION_MAX = 200;
const UPLOAD_MAX = MAX_BLOB_BYTES + 512 * 1024;
const COLOR_KEYS = ["background", "surface", "muted", "text", "textMuted", "accent", "accentText", "border", "danger"] as const;
const COLOR_HINTS: Readonly<Record<string, string>> = {
  background: "The page.",
  surface: "Raised areas: cards and boxes.",
  muted: "Quiet areas.",
  text: "Body text.",
  textMuted: "Secondary text.",
  accent: "Buttons and links.",
  accentText: "Text on the accent colour.",
  border: "Lines and borders.",
  danger: "Error messages.",
};

const STALE_TEXT =
  "Your unpublished changes changed in another tab or window since this page was opened. Nothing was saved. Look at the page as it is now and make the change again.";

const DONE: Readonly<Record<string, string>> = {
  saved: "Saved to your unpublished changes. Preview them, or publish them on the Publish page.",
  unchanged: "Nothing changed.",
  waiting:
    "Saved and sent for approval: this change needs an owner's or admin's approval, on the Approvals page. Your next edits start a new set of changes.",
  published: "Published. The site shows your changes now.",
  discarded: "Your unpublished changes were discarded.",
  restarted: "Your changes were proposed again against the live site. Preview them, then publish.",
  "rolled-back": "Rolled back. The site shows the version you chose.",
};

const words = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const shortName = (ref: string) => {
  const last = (ref.split("@")[0] ?? ref).split(".").pop() ?? ref;
  return last.charAt(0).toUpperCase() + last.slice(1);
};
function summary(inst: Instance): string {
  const props = inst.props as Record<string, unknown>;
  const key =
    SUMMARY_PROPS.find((k) => typeof props[k] === "string" && props[k] !== "") ??
    Object.keys(props).find((k) => typeof props[k] === "string");
  return key ? clip(String(props[key]), 80) : "";
}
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
    return `That was refused (${e.reason}). ${e.message}${stepUp ? ` Confirm it is you at ${stepUp}, then try again.` : ""}`;
  };

  /** The signed-in person and the site as they are editing it, or the response that says why not. */
  async function load(request: Request): Promise<Ctx | Response> {
    if (!deps.changeSets || !deps.graph || !deps.auth)
      return message(
        request,
        404,
        "Site editor",
        "The site editor needs change sets, the graph, and sign-in, and this site has not set them up.",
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
        who: `${session.actor.role ?? "person"} ${session.actor.id}`,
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

  const draftBar = (ctx: Ctx): DraftBar => ({
    id: ctx.drafts.current?.id ?? null,
    changes: (ctx.drafts.current?.ops ?? []).map(describeOp),
    broken: ctx.site.broken,
    waiting: ctx.drafts.waiting,
  });
  const render = (ctx: Ctx, s: Omit<Shell, "nonce" | "who" | "csrf" | "draft">, body: Html, extra: Extra = {}) =>
    page(
      ctx.nonce,
      extra.status ?? 200,
      shell(
        {
          ...s,
          nonce: ctx.nonce,
          who: ctx.who,
          csrf: ctx.csrf,
          draft: draftBar(ctx),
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
  const describe = (ctx: Ctx, def: ComponentDef<unknown>) => {
    if (!isComposite(def)) return "";
    const d = (ctx.site.graph.get(def.composite.nodeId)?.data as { description?: unknown } | undefined)?.description;
    return typeof d === "string" ? d : "";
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
        text: `Your unpublished changes hold ${merged.length} operations. Publish or discard them before making more.`,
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
        return { kind: "refused", status: 409, text: `The change was not saved: it is ${r.status} (${r.reason}).` };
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
          notice: { kind: "error", text: "The change was not saved: it does not fit the site. Fix what is listed and save again." },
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
    const body = html` <h2>Pages</h2>
      <ul class="plain">
        ${ctx.pages.map(
          (p) =>
            html`<li class="card">
              <div class="row">
                <a class="grow" href="/_enid/edit/page?${q({ id: p.id })}">${pageTitle(p)}</a>
                <span class="meta">${p.paths.length ? p.paths.join(", ") : "No path: not on the site"}</span>
              </div>
            </li>`,
        )}
      </ul>
      <p><a href="/_enid/edit/new-page">Add a page</a></p>
      ${
        deps.siteManager
          ? html`<h2>Ask the Site Manager</h2>
              <form method="post" action="/_enid/edit/ask">
                ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}
                <div class="field">
                  <label for="f-task">What should change?</label>
                  <p class="hint" id="f-task-hint">
                    It proposes changes for approval; nothing is published without one. See them on the
                    <a href="/_enid/approvals">Approvals</a> page.
                  </p>
                  <textarea id="f-task" name="task" required maxlength="4000" rows="3" aria-describedby="f-task-hint"></textarea>
                </div>
                <div class="field check">
                  <input type="checkbox" id="f-dry" name="dryRun" value="true" checked />
                  <label for="f-dry">Dry run: show what it would propose, and propose nothing</label>
                </div>
                <button type="submit">Ask</button>
              </form>`
          : html``
      }`;
    return render(ctx, { title: "Your site", nav: "pages", notice: doneNotice(new URL(ctx.request.url)) }, body, extra);
  }

  function sectionCard(ctx: Ctx, p: PageInfo, inst: Instance, index: number, count: number, back: string) {
    const name = shortName(inst.component);
    const text = summary(inst);
    const move = (dir: "up" | "down", label: string) =>
      html`<form method="post" action="/_enid/edit/section-move" class="inline">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", p.id)}${hidden("id", inst.id)}${hidden("dir", dir)}${hidden("back", back)}
        <button type="submit" aria-label="${label} ${name}${text ? `: ${text}` : ""}">${label}</button>
      </form>`;
    return html`<li class="card">
      <div class="row">
        <div class="grow"><strong>${name}</strong>${text ? html` <span class="meta">${text}</span>` : html``}</div>
        <a href="/_enid/edit/section?${q({ page: p.id, id: inst.id })}" aria-label="Edit ${name}${text ? `: ${text}` : ""}">Edit</a>
        ${index > 0 ? move("up", "Move up") : html``} ${index < count - 1 ? move("down", "Move down") : html``}
        <a
          href="/_enid/edit/confirm?${q({ action: "remove", page: p.id, id: inst.id })}"
          aria-label="Remove ${name}${text ? `: ${text}` : ""}"
          >Remove</a
        >
      </div>
    </li>`;
  }

  function pageScreen(ctx: Ctx, url: URL, extra: Extra = {}) {
    const p = findPage(ctx, url.searchParams.get("id") ?? extra.posted?.get("page") ?? null);
    if (!p)
      return message(ctx.request, 404, "Page not found", "That page is not on the site. Pick one from the list.", {
        href: "/_enid/edit",
        label: "Your pages",
      });
    const posted = extra.posted;
    const path = p.paths[0] ?? "";
    const val = (k: string, v: string) => posted?.get(k) ?? v;
    const err = (k: string) => extra.errors?.find((e) => e.field === k)?.text;
    const errLine = (k: string) => (err(k) ? html`<p class="err" id="f-${k}-err">${err(k)}</p>` : html``);
    const back = `/_enid/edit/page?${q({ id: p.id })}`;
    const body = html` <p><a href="/_enid/edit">All pages</a>${p.paths.length ? html` · On the site at ${p.paths.join(", ")}` : html``}</p>
      <h2>Page settings</h2>
      <form method="post" action="/_enid/edit/page-save" class="card">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", p.id)}
        <div class="field">
          <label for="f-title">Title</label>${errLine("title")}
          <input type="text" id="f-title" name="title" value="${val("title", p.title)}" maxlength="200" required />
        </div>
        <div class="field">
          <label for="f-description">Description</label>
          <p class="hint" id="f-description-hint">Shown in search results. Optional.</p>
          ${errLine("description")}
          <textarea id="f-description" name="description" maxlength="500" rows="2" aria-describedby="f-description-hint">
${val("description", p.description)}</textarea>
        </div>
        ${
          path && path !== "/"
            ? html`<div class="field">
                  <label for="f-path">Path</label>
                  <p class="hint" id="f-path-hint">Where the page is on the site, like /about.</p>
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
                  <label for="f-redirect">If the path changes, send visitors from the old path to the new one</label>
                </div>`
            : html``
        }
        <button type="submit" class="primary">Save page settings</button>
      </form>
      ${slotsOf(p).map((slot) => {
        const list = p.slots[slot] ?? [];
        const label = SLOT_LABELS[slot] ?? slot;
        return html`<h2>${label}</h2>
          ${
            list.length
              ? html`<ul class="plain" aria-label="${label}">
                  ${list.map((inst, i) => sectionCard(ctx, p, inst, i, list.length, back))}
                </ul>`
              : html`<p>No sections here yet.</p>`
          }
          <p><a href="/_enid/edit/add?${q({ page: p.id, slot })}">Add a section to ${label.toLowerCase()}</a></p>`;
      })}
      <h2>Delete this page</h2>
      ${
        p.paths.includes("/")
          ? html`<p>The home page stays: it is what visitors see first.</p>`
          : html`<p><a href="/_enid/edit/confirm?${q({ action: "delete-page", page: p.id })}">Delete “${pageTitle(p)}”</a></p>`
      }`;
    return render(ctx, { title: pageTitle(p), nav: "pages", notice: doneNotice(url) }, body, { ...extra, notice: extra.notice });
  }

  /** The form fields of a component, filled from a value or a refused post. */
  function fieldsHtml(def: ComponentDef<unknown>, props: Record<string, unknown>, extra: Extra) {
    return fieldsOf(def).map((f) =>
      fieldHtml(f, {
        value: props[f.name] ?? (extra.posted ? undefined : f.default),
        posted: extra.posted ? (extra.posted.get(fieldName(f.name)) ?? "") : undefined,
        error: extra.errors?.find((e) => e.field === f.name)?.text,
        uploads: deps.uploads !== undefined,
        showImage,
      }),
    );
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
    const name = shortName(at.inst.component);
    const back = `/_enid/edit/section?${q({ page: p.id, id: at.inst.id })}`;
    const slotNames = [...new Set([...(def?.slots ?? []), ...Object.keys(at.inst.slots ?? {})])];
    const crumbs = html`<p>
      <a href="/_enid/edit/page?${q({ id: p.id })}">${pageTitle(p)}</a>
      ${at.trail.slice(0, -1).map((t) => html` › <a href="/_enid/edit/section?${q({ page: p.id, id: t.id })}">${shortName(t.component)}</a>`)}
      › ${name}
    </p>`;
    const body = html`${crumbs}
    ${
      def
        ? html`${describe(ctx, def) ? html`<p class="meta">${describe(ctx, def)}</p>` : html``}
            <form
              method="post"
              action="/_enid/edit/section-save"
              class="card"
              ${multipart(def) ? html` enctype="multipart/form-data"` : html``}
            >
              ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", p.id)}${hidden("id", at.inst.id)}
              ${fieldsHtml(def, at.inst.props as Record<string, unknown>, extra)}
              <button type="submit" class="primary">Save</button>
            </form>`
        : html`<p class="warn">This section's component (${at.inst.component}) is not on this site, so it cannot be edited here.</p>`
    }
    ${slotNames.map((slot) => {
      const list = at.inst.slots?.[slot] ?? [];
      return html`<h2>Items in “${slot}”</h2>
        ${
          list.length
            ? html`<ul class="plain" aria-label="Items in ${slot}">
                ${list.map((c, i) => sectionCard(ctx, p, c, i, list.length, back))}
              </ul>`
            : html`<p>No items yet.</p>`
        }
        <p><a href="/_enid/edit/add?${q({ page: p.id, parent: at.inst.id, slot })}">Add an item to “${slot}”</a></p>`;
    })}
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
      return message(ctx.request, 404, "Not found", "There is no such place to add to. Start from the page.", {
        href: "/_enid/edit",
        label: "Your pages",
      });
    const where = place.parent
      ? `“${place.slot}” in ${shortName(place.parent.component)}`
      : (SLOT_LABELS[place.slot] ?? place.slot).toLowerCase();
    const ref = params.get("component");
    const chosen = ref ? addable(ctx).find((a) => a.ref === ref) : undefined;
    const crumbs = html`<p><a href="/_enid/edit/page?${q({ id: place.p.id })}">${pageTitle(place.p)}</a> › Add to ${where}</p>`;
    if (chosen) {
      const body = html`${crumbs}${describe(ctx, chosen.def) ? html`<p class="meta">${describe(ctx, chosen.def)}</p>` : html``}
        <form
          method="post"
          action="/_enid/edit/section-add"
          class="card"
          ${multipart(chosen.def) ? html` enctype="multipart/form-data"` : html``}
        >
          ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${hidden("page", place.p.id)}${hidden("slot", place.slot)}${hidden("parent", place.parent?.id ?? "")}${hidden("component", chosen.ref)}
          ${fieldsHtml(chosen.def, {}, extra)}
          <button type="submit" class="primary">Add ${shortName(chosen.ref)}</button>
        </form>
        ${pathList(allPaths(ctx))}`;
      return render(ctx, { title: `Add ${shortName(chosen.ref)}`, nav: "pages" }, body, extra);
    }
    const all = addable(ctx);
    const suggested = place.parent ? place.parent.component.split("@")[0]?.replace(/s$/, "") : undefined;
    const sections = all.filter((a) => isComposite(a.def));
    const blocks = all.filter((a) => !isComposite(a.def));
    const item = (a: { ref: string; def: ComponentDef<unknown> }) =>
      html`<li class="card">
        <a
          href="/_enid/edit/add?${q({ page: place.p.id, slot: place.slot, ...(place.parent ? { parent: place.parent.id } : {}), component: a.ref })}"
          >${shortName(a.ref)}</a
        >
        ${a.ref.split("@")[0] === suggested ? html` <strong>(suggested)</strong>` : html``}
        ${describe(ctx, a.def) ? html`<p class="meta">${describe(ctx, a.def)}</p>` : html`<p class="meta">${a.ref}</p>`}
      </li>`;
    const body = html`${crumbs}
      <h2>Sections</h2>
      ${
        sections.length
          ? html`<ul class="plain">
              ${sections.map(item)}
            </ul>`
          : html`<p>This site has no ready-made sections.</p>`
      }
      <h2>Building blocks</h2>
      <ul class="plain">
        ${blocks.map(item)}
      </ul>`;
    return render(ctx, { title: `Add to ${where}`, nav: "pages" }, body, extra);
  }

  function newPageScreen(ctx: Ctx, extra: Extra = {}) {
    const posted = extra.posted;
    const err = (k: string) => extra.errors?.find((e) => e.field === k)?.text;
    const chosen = posted?.get("template") ?? (deps.pageTemplates?.[0] ? `t:${deps.pageTemplates[0].id}` : "blank");
    const option = (value: string, label: string, hint: string) =>
      html`<div class="check">
        <input type="radio" id="f-template-${value}" name="template" value="${value}" ${value === chosen ? html`checked` : html``} />
        <label for="f-template-${value}">${label}</label>${hint ? html` <span class="meta">${hint}</span>` : html``}
      </div>`;
    const body = html`<p><a href="/_enid/edit">All pages</a></p>
      <form method="post" action="/_enid/edit/page-new" class="card">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}
        <div class="field">
          <label for="f-title">Title</label>${err("title") ? html`<p class="err">${err("title")}</p>` : html``}
          <input type="text" id="f-title" name="title" value="${posted?.get("title") ?? ""}" maxlength="200" required />
        </div>
        <div class="field">
          <label for="f-path">Path</label>
          <p class="hint" id="f-path-hint">Where the page goes on the site, like /about.</p>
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
          ${(deps.pageTemplates ?? []).map((t) => option(`t:${t.id}`, t.name, t.description ?? ""))}
          ${option("blank", "A blank page", "The site's header and footer, and a heading.")}
          ${ctx.pages.map((p) => option(`copy:${p.id}`, `A copy of “${pageTitle(p)}”`, ""))}
        </fieldset>
        <button type="submit" class="primary">Add the page</button>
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
    const body = html`<form method="post" action="/_enid/edit/theme-save" class="card">
      ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}
      <fieldset>
        <legend>Colours</legend>
        ${COLOR_KEYS.map((k) => {
          const id = `f-color-${k}`;
          return html`<div class="field">
            <label for="${id}">${k.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase())}</label>
            <p class="hint" id="${id}-hint">${COLOR_HINTS[k]}</p>
            ${err(`color.${k}`) ? html`<p class="err">${err(`color.${k}`)}</p>` : html``}
            <input
              type="color"
              id="${id}"
              name="color.${k}"
              value="${posted?.get(`color.${k}`) ?? theme.color[k]}"
              aria-describedby="${id}-hint"
            />
          </div>`;
        })}
      </fieldset>
      <fieldset>
        <legend>Fonts</legend>
        ${(["body", "heading"] as const).map((k) => {
          const current = posted?.get(`font.${k}`) ?? theme.font[k];
          return html`<div class="field">
            <label for="f-font-${k}">${k === "body" ? "Body text" : "Headings"}</label>
            <select id="f-font-${k}" name="font.${k}">
              ${fonts.map((f) => (f === current ? html`<option value="${f}" selected>${f}</option>` : html`<option value="${f}">${f}</option>`))}
            </select>
          </div>`;
        })}
      </fieldset>
      <button type="submit" class="primary">Save the theme</button>
    </form>`;
    return render(ctx, { title: "Theme", nav: "theme", notice: doneNotice(url) }, body, extra);
  }

  async function publishScreen(ctx: Ctx, url: URL, extra: Extra = {}) {
    const d = ctx.drafts.current;
    let versions: { id: string; at: string; intent: string; live: boolean }[] = [];
    let versionsNote = "";
    if (deps.versions) {
      try {
        const history = await deps.versions.history(projectId, ctx.by, 40);
        const live = history.find((h) => h.liveIn.includes(deps.env))?.id ?? null;
        for (const h of history) {
          let published = h.changeSetId === null;
          if (!published && h.changeSetId) {
            const cs = await (deps.changeSets as ChangeSetService).get(projectId, h.changeSetId, ctx.by).catch(() => null);
            published = cs?.resultVersion === h.id && (cs.status === "published" || cs.status === "rolled_back");
          }
          if (published) versions.push({ id: h.id, at: h.createdAt, intent: h.intent ?? "The first version", live: h.id === live });
        }
        versions = versions.slice(0, 20);
      } catch (e) {
        if (!(e instanceof ChangeSetError)) throw e;
        versionsNote = `The version history is not available to you (${e instanceof PolicyDeniedError ? e.reason : e.message}).`;
      }
    } else versionsNote = "This site has no version history.";
    const body = html` <h2>Unpublished changes</h2>
      ${
        d
          ? html`<div class="card">
              <ul>
                ${d.ops.map((op) => html`<li>${describeOp(op)}</li>`)}
              </ul>
              ${
                d.findings.filter((f) => f.level === "warning").length
                  ? html`<p><strong>Warnings</strong></p>
                      <ul>
                        ${d.findings.filter((f) => f.level === "warning").map((f) => html`<li>${f.message}</li>`)}
                      </ul>`
                  : html``
              }
              <div class="row">
                <form method="post" action="/_enid/edit/preview" class="inline">
                  ${controls(ctx.csrf, d.id)}<button type="submit">Preview</button>
                </form>
                <form method="post" action="/_enid/edit/publish" class="inline">
                  ${controls(ctx.csrf, d.id)}<button type="submit" class="primary">Publish</button>
                </form>
                <a href="/_enid/edit/confirm?${q({ action: "discard" })}">Discard</a>
              </div>
              <p class="hint">
                Preview shows the site with these changes in this browser only, until you
                <a href="/_enid/preview/exit">leave the preview</a>.
              </p>
            </div>`
          : extra.conflict
            ? html``
            : html`<p>No unpublished changes. Edit a page, then publish it here.</p>`
      }
      ${
        extra.conflict
          ? html`<div class="card">
              <p><strong>The changes that were not published:</strong></p>
              <ul>
                ${extra.conflict.ops.map((op) => html`<li>${describeOp(op)}</li>`)}
              </ul>
              ${
                extra.stuck
                  ? html``
                  : html`<form method="post" action="/_enid/edit/restart">
                      ${controls(ctx.csrf, d?.id ?? null)}${hidden("from", extra.conflict.id)}
                      <button type="submit" class="primary" autofocus>Start again from the live site</button>
                    </form>`
              }
            </div>`
          : html``
      }
      <h2>Published versions</h2>
      ${
        versionsNote
          ? html`<p>${versionsNote}</p>`
          : versions.length
            ? html`<table>
                <caption class="meta">
                  Newest first. Rolling back makes the site show an earlier version; nothing is deleted.
                </caption>
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">What changed</th>
                    <th scope="col">Action</th>
                  </tr>
                </thead>
                <tbody>
                  ${versions.map(
                    (v) =>
                      html`<tr>
                        <td>${v.at.replace("T", " ").slice(0, 16)} UTC</td>
                        <td>${clip(v.intent, 200)}</td>
                        <td>
                          ${
                            v.live
                              ? html`<strong>Live now</strong>`
                              : html`<a
                                  href="/_enid/edit/confirm?${q({ action: "rollback", version: v.id })}"
                                  aria-label="Roll back to the version of ${v.at.slice(0, 16)}"
                                  >Roll back</a
                                >`
                          }
                        </td>
                      </tr>`,
                  )}
                </tbody>
              </table>`
            : html`<p>No published versions yet.</p>`
      }`;
    return render(ctx, { title: "Publish", nav: "publish", notice: doneNotice(url) }, body, extra);
  }

  async function leadsScreen(ctx: Ctx, url: URL) {
    const collections: { name: string; label: string }[] = [];
    for (const [, n] of ctx.site.graph) {
      if (n.type !== "collection") continue;
      const d = n.data as { name?: unknown; label?: unknown };
      if (typeof d.name === "string") collections.push({ name: d.name, label: typeof d.label === "string" ? d.label : d.name });
    }
    collections.sort((a, b) => (a.label < b.label ? -1 : 1));
    const chosen = collections.find((c) => c.name === url.searchParams.get("collection")) ?? collections[0];
    let table: Html = html``;
    let notice: Notice | undefined;
    let status = 200;
    if (!deps.records) notice = { kind: "error", text: "This site does not keep form submissions." };
    else if (chosen) {
      try {
        const { records } = await deps.records.list(projectId, ctx.by, { collection: chosen.name, limit: 100 });
        table = leadsTable(records);
      } catch (e) {
        if (e instanceof PolicyDeniedError) {
          notice = { kind: "error", text: `You may not read form submissions (${e.reason}). Ask an owner for access.` };
          status = 403;
        } else if (e instanceof RecordsError) notice = { kind: "error", text: e.message };
        else throw e;
      }
    }
    const body = html` ${
      collections.length > 1
        ? html`<nav aria-label="Forms">
            <ul class="plain row">
              ${collections.map((c) =>
                c === chosen
                  ? html`<li>
                      <a href="/_enid/edit/leads?${q({ collection: c.name })}" aria-current="page"><strong>${c.label}</strong></a>
                    </li>`
                  : html`<li><a href="/_enid/edit/leads?${q({ collection: c.name })}">${c.label}</a></li>`,
              )}
            </ul>
          </nav>`
        : html``
    }
    ${
      chosen
        ? html`<h2>${chosen.label}</h2>
            ${table}`
        : html`<p>This site has no forms.</p>`
    }`;
    return render(ctx, { title: "Leads", nav: "leads" }, body, { notice, status });
  }

  function leadsTable(records: readonly RecordView[]): Html {
    if (!records.length) return html`<p>No submissions yet.</p>`;
    const keys = [...new Set(records.flatMap((r) => Object.keys(r.fields)))].slice(0, 12);
    const cell = (v: unknown) => clip(v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v), 2000);
    const withheld = records.some((r) => r.personal === "withheld");
    const unreadable = records.some((r) => r.personal === "unreadable");
    const customers = records.some((r) => r.customer);
    return html`<div class="visitor">
      <p class="meta">Submitted by visitors: their words, shown as text. Newest first.</p>
      ${withheld ? html`<p class="meta">Personal details are withheld: reading them needs the leads.read permission.</p>` : html``}
      ${unreadable ? html`<p class="meta">Some personal details cannot be opened: the key that sealed them is not available.</p>` : html``}
      <table>
        <thead>
          <tr>
            <th scope="col">Received</th>
            ${customers ? html`<th scope="col">Customer</th>` : html``} ${keys.map((k) => html`<th scope="col">${k}</th>`)}
          </tr>
        </thead>
        <tbody>
          ${records.map(
            (r) =>
              html`<tr>
                <td>${r.createdAt.replace("T", " ").slice(0, 16)} UTC</td>
                ${customers ? html`<td>${cell(r.customer)}</td>` : html``} ${keys.map((k) => html`<td>${cell(r.fields[k])}</td>`)}
              </tr>`,
          )}
        </tbody>
      </table>
    </div>`;
  }

  function confirmScreen(ctx: Ctx, url: URL) {
    const action = url.searchParams.get("action");
    const yes = (verb: string, label: string, fields: Html, danger = true) =>
      html`<form method="post" action="/_enid/edit/${verb}" class="card">
        ${controls(ctx.csrf, ctx.drafts.current?.id ?? null)}${fields}
        <div class="row">
          <button type="submit" class="${danger ? "danger" : "primary"}" autofocus>${label}</button
          ><a
            href="${url.searchParams.get("page") ? `/_enid/edit/page?${q({ id: url.searchParams.get("page") ?? "" })}` : action === "rollback" || action === "discard" ? "/_enid/edit/publish" : "/_enid/edit"}"
            >No, go back</a
          >
        </div>
      </form>`;
    const missing = () =>
      message(ctx.request, 404, "Not found", "There is nothing to confirm here.", { href: "/_enid/edit", label: "Your pages" });
    if (action === "delete-page") {
      const p = findPage(ctx, url.searchParams.get("page"));
      if (!p || p.paths.includes("/")) return missing();
      return render(
        ctx,
        { title: `Delete “${pageTitle(p)}”?`, nav: "pages" },
        html`<p>
            The page${p.paths.length ? ` at ${p.paths.join(", ")}` : ""} is removed from the site when you publish. If you are an editor, an
            owner or admin approves it first. You can roll back after publishing.
          </p>
          ${yes("page-delete", "Yes, delete the page", hidden("page", p.id))}`,
      );
    }
    if (action === "remove") {
      const p = findPage(ctx, url.searchParams.get("page"));
      const id = url.searchParams.get("id");
      const at = p && id && ID.test(id) ? locate(p.slots, id) : null;
      if (!p || !at) return missing();
      const text = summary(at.inst);
      return render(
        ctx,
        { title: `Remove ${shortName(at.inst.component)}?`, nav: "pages" },
        html`<p>
            ${text ? `“${text}” is` : "It is"} removed from
            “${pageTitle(p)}”${at.inst.slots && Object.values(at.inst.slots).some((l) => l.length) ? ", with the items inside it" : ""}. It
            stays on the live site until you publish.
          </p>
          ${yes("section-remove", "Yes, remove it", html`${hidden("page", p.id)}${hidden("id", at.inst.id)}`)}`,
      );
    }
    if (action === "discard") {
      const d = ctx.drafts.current;
      if (!d) return missing();
      return render(
        ctx,
        { title: "Discard your unpublished changes?", nav: "publish" },
        html`<p>${words(d.ops.length, "change is", "changes are")} thrown away. The live site does not change.</p>
          ${yes("discard", "Yes, discard them", html``)}`,
      );
    }
    if (action === "rollback") {
      const v = url.searchParams.get("version");
      if (!v || !ID.test(v)) return missing();
      return render(
        ctx,
        { title: "Roll back the site?", nav: "publish" },
        html`<p>The live site goes back to the version you picked. Later versions stay in the history, so you can roll forward again.</p>
          ${yes("rollback", "Yes, roll back", html`${hidden("version", v)}`)}`,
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
        if (!p) return pageScreen(ctx, url, { status: 404, notice: { kind: "error", text: "That page is not on the site any more." } });
        const again = (extra: Extra) => pageScreen(ctx, url, { ...extra, posted: f });
        if (stale) return again({ status: 409, notice: staleNotice });
        const title = (f.get("title") ?? "").trim();
        const description = (f.get("description") ?? "").replace(/\r\n?/g, "\n").trim();
        const errors: FieldError[] = [];
        if (!title || title.length > 200) errors.push({ field: "title", label: "Title", text: "Enter a title of at most 200 characters." });
        if (description.length > 500) errors.push({ field: "description", label: "Description", text: "Use at most 500 characters." });
        const oldPath = p.paths[0] ?? "";
        /** Where the redirect at a path leads, or null when there is none. */
        const redirectTo = (path: string): unknown =>
          ctx.site.graph.get(`${REDIRECT_PREFIX}${path}`)?.type === "redirect"
            ? ((ctx.site.graph.get(`${REDIRECT_PREFIX}${path}`)?.data as { to?: unknown }).to ?? null)
            : null;
        const rawPath = f.get("path");
        const newPath = rawPath === null || oldPath === "/" || !oldPath ? oldPath : normalizePath(rawPath.trim());
        if (newPath === null)
          errors.push({ field: "path", label: "Path", text: "Start with / and use letters, digits, - and /, like /about." });
        else if (
          newPath !== oldPath &&
          (ctx.site.graph.has(routeId(newPath)) || (redirectTo(newPath) !== null && redirectTo(newPath) !== oldPath))
        )
          errors.push({ field: "path", label: "Path", text: `${newPath} is already used on the site. Choose another path.` });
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
        if (!title || title.length > 200) errors.push({ field: "title", label: "Title", text: "Enter a title of at most 200 characters." });
        if (!path) errors.push({ field: "path", label: "Path", text: "Start with / and use letters, digits, - and /, like /about." });
        else if (ctx.site.graph.has(routeId(path)) || ctx.site.graph.has(`${REDIRECT_PREFIX}${path}`))
          errors.push({ field: "path", label: "Path", text: `${path} is already used on the site. Choose another path.` });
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
        if (!p) return homeScreen(ctx, { status: 404, notice: { kind: "error", text: "That page is not on the site any more." } });
        if (p.paths.includes("/"))
          return homeScreen(ctx, { status: 400, notice: { kind: "error", text: "The home page cannot be deleted here." } });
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
          return message(request, 404, "Not found", "There is no such place or component. Start from the page.", {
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
          if (!/^#[0-9a-f]{6}$/.test(v)) errors.push({ field: `color-${k}`, label: k, text: "Use a colour like #1a73e8." });
          else if (v !== theme.color[k].toLowerCase()) color[k] = v;
        }
        const font: Record<string, string> = {};
        for (const k of ["body", "heading"] as const) {
          const v = f.get(`font.${k}`) ?? "";
          if (!(FONT_NAMES as readonly string[]).includes(v))
            errors.push({ field: `font-${k}`, label: k, text: `Choose one of ${FONT_NAMES.join(", ")}.` });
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
            notice: d ? staleNotice : { kind: "error", text: "There are no unpublished changes to preview." },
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
            notice: d ? staleNotice : { kind: "error", text: "There are no unpublished changes to publish." },
          });
        try {
          const r = await (deps.changeSets as ChangeSetService).publishAs(projectId, d.id, deps.env, ctx.by);
          if (r.status === "published") return redirect("/_enid/edit/publish?done=published");
          const text =
            r.status === "conflict"
              ? "Someone published a change to the same part of the site after you started. Start again from the live site: your changes are proposed again against it, so you can check them before publishing."
              : r.status === "invalid"
                ? `Your changes no longer fit the site: ${r.findings[0]?.message ?? "they do not validate"}. Discard them and make them again.`
                : r.status === "awaiting_approval"
                  ? `This needs approval first (${r.reason}). An owner or admin approves it on the Approvals page.`
                  : "Another publish is running. Try again in a moment.";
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
            notice: { kind: "error", text: "Publish or discard your newer changes first, then start again." },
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
          return publishScreen(ctx, url, { status: 404, notice: { kind: "error", text: "There are no changes of yours to start again." } });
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
              text: `These changes cannot start again as they are. ${carried.finding.message} Nothing was changed: make the changes you still want again, on the pages as they are now.`,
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
          return publishScreen(ctx, url, { status: 404, notice: { kind: "error", text: "There is no such version to roll back to." } });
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
          return homeScreen(ctx, { status: 404, notice: { kind: "error", text: "This site has no Site Manager to ask." } });
        try {
          const r = await deps.siteManager.ask(ctx.by, { task: f.get("task") ?? "", dryRun: f.get("dryRun") === "true" });
          return homeScreen(ctx, {
            notice: {
              kind: "done",
              text: `${r.dryRun ? "Dry run" : "Run"} ${r.runId} started. What it proposes waits on the Approvals page; nothing is published without approval.`,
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
