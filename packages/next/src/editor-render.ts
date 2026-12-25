/**
 * The site editor's HTML (docs/proposals/2026-12-03-site-editor-plan.md).
 *
 * Every screen is built from the escaping html`` template of the approvals page: each value from
 * the graph, a change set, a lead, or the request is escaped unless it is already Html, and nothing
 * here makes Html from a string except the fixed style sheet (AGENTS.md rule 12). There is no
 * script: every control is a link or a form post, so the editor works with a keyboard and a screen
 * reader as plain HTML does (labels on every field, one h1, a skip link, an error summary that
 * takes focus and links to each field).
 */
import { esc, html, Html } from "./approvals";
import { fieldName, inputValue, optionLabel, type FieldSpec } from "./editor-forms";
import { dateWords } from "./editor-words";

export { esc, html, Html };

export interface Notice {
  kind: "done" | "error";
  text: string;
}

/** A problem with one field, or with the whole form (field ""). */
export interface FieldError {
  field: string;
  label: string;
  text: string;
}

export interface DraftBar {
  /** The draft's id, or null when there is none. */
  id: string | null;
  /** What the draft changes, one line each (changeLines). */
  changes: readonly string[];
  /** The draft's operations no longer apply to its base. */
  broken: boolean;
  /** The person's change sets that wait for someone else's approval. */
  waiting: readonly { id: string; intent: string }[];
  /** This screen has no other main button: publishing the draft is its next step. */
  lead?: boolean;
}

export interface Shell {
  title: string;
  /** The style element's nonce. */
  nonce: string;
  /** "owner ana", for "Signed in as". */
  who: string;
  /** Which entry of the navigation is this screen. */
  nav: "pages" | "theme" | "publish" | "leads" | null;
  notice?: Notice | undefined;
  errors?: readonly FieldError[] | undefined;
  draft?: DraftBar | undefined;
  /** The per-session form token, for the draft bar's preview button. */
  csrf?: string;
}

const STYLE = `*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
a{color:#0b57d0}a:focus,button:focus,input:focus,select:focus,textarea:focus,summary:focus,[tabindex]:focus{outline:3px solid #f9a825;outline-offset:2px}
.skip{position:absolute;left:-9999px}.skip:focus{left:8px;top:8px;background:#fff;padding:10px 14px;z-index:2}
header{background:#fff;border-bottom:1px solid #ddd}header .in{max-width:760px;margin:0 auto;padding:4px 16px}
nav ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:0 18px}nav a{display:inline-flex;align-items:center;min-height:44px;text-decoration:none}
nav a:hover{text-decoration:underline}nav a[aria-current]{font-weight:700;color:#1a1a1a;box-shadow:inset 0 -3px #0b57d0}
.who{color:#555;margin:0 0 6px;font-size:14px;overflow-wrap:anywhere}main{max-width:760px;margin:0 auto;padding:20px 16px 48px}main:focus{outline:none}
h1{font-size:26px;line-height:1.25;margin:0 0 12px;overflow-wrap:anywhere}h2{font-size:19px;margin:28px 0 8px;overflow-wrap:anywhere}h3{font-size:16px;margin:20px 0 6px}
p{margin:0 0 12px;overflow-wrap:anywhere}.notice{padding:12px 16px;border-radius:10px;margin:0 0 16px}.done{background:#e6f4ea}.error{background:#fdecea}
.errors{border:2px solid #b3261e;border-radius:10px;padding:12px 16px;margin:0 0 16px;background:#fff}.errors h2{margin:0 0 6px}.errors ul{margin:0;padding-left:20px}
.bar{background:#fff;border:1px solid #ddd;border-radius:10px;padding:12px 16px;margin:0 0 16px}.bar p{margin:0 0 10px}.bar p:last-child{margin:0}
.quiet{color:#555;font-size:14px;margin:0 0 16px}.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:0 0 12px}
.row{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}.grow{flex:1 1 200px;min-width:0;overflow-wrap:anywhere}
.meta{color:#555;font-size:14px;overflow-wrap:anywhere}.warn{background:#fff4e5;border-left:4px solid #e65100;padding:10px 14px;margin:0 0 12px}
.list{list-style:none;padding:0;margin:0 0 12px;background:#fff;border:1px solid #ddd;border-radius:10px}.list>li{position:relative;padding:12px 16px;border-top:1px solid #ddd}
.list>li:first-child{border-top:0}.list .meta{display:block}.list p{margin:0 0 6px}.list details{margin:0}.list summary{font-size:14px}
.pick a:first-child{display:inline-block;font-weight:600}.pick a:first-child::after{content:"";position:absolute;inset:0;border-radius:10px}.pick>li:hover{background:#f3f6fc}
.changes{margin:0 0 12px;padding-left:20px}.changes li{margin:0 0 6px;overflow-wrap:anywhere}
.row+.hint{margin-top:12px}.field{margin:0 0 20px}.field label,.field legend{display:block;font-weight:600;margin:0 0 4px}.hint{color:#555;font-size:14px;margin:0 0 6px}
.field .err,.err{color:#b3261e;font-weight:600;margin:0 0 6px}input[type=text],input[type=number],input[type=url],input[type=file],select,textarea{font:inherit;padding:8px 10px;min-height:44px;border:1px solid #767676;border-radius:8px;width:100%;background:#fff}
textarea{min-height:5em}input[type=color]{width:88px;height:44px;padding:4px;border:1px solid #767676;border-radius:8px;background:#fff}
.check{display:flex;flex-wrap:wrap;align-items:center;gap:0 10px}.check input{width:22px;height:22px;margin:0;flex:none}.check label{flex:1 1 0;font-weight:400;margin:0;padding:10px 0;min-height:44px}
.check .hint,.check .err{flex:1 1 100%}.check .sub{color:#555;font-size:14px;display:block}
button,.button{font:inherit;display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:8px 18px;border:1px solid #767676;border-radius:8px;background:#fff;color:#1a1a1a;text-decoration:none;cursor:pointer}
button.primary,.button.primary{background:#0b57d0;border-color:#0b57d0;color:#fff}button.danger{background:#b3261e;border-color:#b3261e;color:#fff}.button.away{border-color:#b3261e;color:#b3261e}
form.inline{display:inline}fieldset{border:0;margin:0 0 20px;padding:0}legend{padding:0}fieldset>legend{font-weight:600}fieldset:not(.field)>legend{font-size:19px;margin:0 0 12px}
summary{cursor:pointer;color:#0b57d0;min-height:44px;padding:10px 0;overflow-wrap:anywhere}details{margin:0 0 12px}.card>details:last-child{margin:0}details[open]>summary{margin:0 0 6px}
.preview-img{max-width:240px;max-height:160px;display:block;margin:0 0 8px;border:1px solid #ddd;border-radius:8px}ul.plain{list-style:none;padding:0;margin:0}
.visitor dl{margin:8px 0 0;display:grid;grid-template-columns:minmax(0,1fr);gap:0}.visitor dt{color:#555;font-size:14px}.visitor dd{margin:0 0 10px;overflow-wrap:anywhere;white-space:pre-wrap}
code{background:#f1f1f1;padding:0 3px;border-radius:3px;overflow-wrap:anywhere}@media(min-width:600px){.visitor dl{grid-template-columns:220px minmax(0,1fr);gap:0 16px}}`;

/** Response headers for an editor page: no cache, no framing, no script, styles by nonce. */
export function editorHeaders(nonce: string, imageHosts: readonly string[]): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": [
      "default-src 'none'",
      `style-src 'nonce-${nonce}'`,
      ["img-src 'self'", ...imageHosts.map((h) => `https://${h}`)].join(" "),
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join("; "),
    "Referrer-Policy": "same-origin",
  };
}

const NAV: readonly [Shell["nav"], string, string][] = [
  ["pages", "/_enid/edit", "Pages"],
  ["theme", "/_enid/edit/theme", "Colours and fonts"],
  ["publish", "/_enid/edit/publish", "Publish"],
  ["leads", "/_enid/edit/leads", "Enquiries"],
];

/** A hidden field. */
export const hidden = (name: string, value: string) => html`<input type="hidden" name="${name}" value="${value}" />`;

/** The control fields every editor form posts: the session token and the draft it was made against. */
export const controls = (csrf: string, draft: string | null) => html`${hidden("csrf", csrf)}${hidden("draft", draft ?? "none")}`;

/** A time as a person reads it, with the exact one for machines. */
export const time = (iso: string) => html`<time datetime="${iso}">${dateWords(iso)}</time>`;

/** Ids and the like, for whoever helps the owner: closed, and never the only place something that matters is said. */
export const technical = (body: Html) =>
  html`<details>
    <summary>Technical details</summary>
    ${body}
  </details>`;

/** What waits for someone else, or nothing. */
export const waitingNote = (waiting: DraftBar["waiting"]) =>
  waiting.length
    ? html`<p>
        ${waiting.length === 1 ? "One set of changes you sent is waiting" : `${waiting.length} sets of changes you sent are waiting`} for an
        owner or admin to approve. <a href="/_enid/approvals">See approvals</a>
      </p>`
    : html``;

/** The draft no longer fits the version it was made on. */
export const BROKEN = html`<p class="warn">
  These changes no longer fit your site, so this page shows the site without them. Throw the draft away on the
  <a href="/_enid/edit/publish">Publish</a> page, then make the changes again.
</p>`;

/** What is a draft and what is live, said once at the top of a screen. */
function draftBar(d: DraftBar, csrf: string | undefined): Html {
  if (!d.id)
    return d.waiting.length
      ? html`<section class="bar" aria-label="Your draft">${waitingNote(d.waiting)}</section>`
      : html`<p class="quiet">No unpublished changes. What you see here is what visitors see.</p>`;
  const n = d.changes.length;
  return html`<section class="bar" aria-label="Your draft">
    <p>
      <strong>${n === 1 ? "1 unpublished change" : `${n} unpublished changes`}.</strong> Visitors do not see your draft until you publish.
    </p>
    ${d.broken ? BROKEN : html``}
    <div class="row">
      <a class="button ${d.lead ? "primary" : ""}" href="/_enid/edit/publish">Review and publish</a>
      ${
        csrf && !d.broken
          ? html`<form method="post" action="/_enid/edit/preview" class="inline">
              ${controls(csrf, d.id)}<button type="submit">Preview</button>
            </form>`
          : html``
      }
    </div>
    ${waitingNote(d.waiting)}
  </section>`;
}

/** A whole page, as HTML text. */
export function shell(s: Shell, body: Html): string {
  const errors = s.errors?.length
    ? html`<div class="errors" role="alert" tabindex="-1" id="errors" autofocus>
        <h2>There is a problem</h2>
        ${s.notice ? html`` : html`<p>Nothing was saved. Fix this, then try again.</p>`}
        <ul>
          ${s.errors.map((e) => (e.field ? html`<li><a href="#f-${e.field}">${e.label}: ${e.text}</a></li>` : html`<li>${e.text}</li>`))}
        </ul>
      </div>`
    : html``;
  const notice = s.notice
    ? html`<p
        class="notice ${s.notice.kind}"
        role="${s.notice.kind === "error" ? "alert" : "status"}"
        tabindex="-1"
        ${s.errors?.length ? html`` : html`autofocus`}
      >
        ${s.notice.text}
      </p>`
    : html``;
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${s.title} · Site editor</title>
        <style nonce="${s.nonce}">
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <a class="skip" href="#main">Skip to the content</a>
        <header>
          <div class="in">
            <nav aria-label="Site editor">
              <ul>
                ${NAV.map(([key, href, label]) =>
                  key === s.nav
                    ? html`<li><a href="${href}" aria-current="page">${label}</a></li>`
                    : html`<li><a href="${href}">${label}</a></li>`,
                )}
                <li><a href="/_enid/needs">Needs you</a></li>
                <li><a href="/_enid/approvals">Approvals</a></li>
              </ul>
            </nav>
            <p class="who">Signed in as ${s.who}.</p>
          </div>
        </header>
        <main id="main" tabindex="-1">
          <h1>${s.title}</h1>
          ${errors}${notice}${s.draft ? draftBar(s.draft, s.csrf) : html``}${body}
        </main>
      </body>
    </html>`.value;
}

/** A page with one message: a refusal or a sign-in prompt. */
export function messagePage(nonce: string, title: string, text: string, link?: { href: string; label: string }): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${title} · Site editor</title>
        <style nonce="${nonce}">
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <main id="main">
          <h1>${title}</h1>
          <p>${text}</p>
          ${link ? html`<p><a class="button" href="${link.href}">${link.label}</a></p>` : html``}
        </main>
      </body>
    </html>`.value;
}

/* ------------------------------------------------------------------------------------------ */
/* Fields                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export interface FieldContext {
  /** The prop's current value (or the posted text, after a refused save). */
  value: unknown;
  /** The posted text, after a refused save: shown instead of the value. */
  posted?: string | undefined;
  error?: string | undefined;
  /** Uploads are on: image fields get a file input. */
  uploads: boolean;
  /** In the closed layout settings, where every field may stay as it is: "Optional." is not repeated. */
  layout?: boolean;
  /** Whether an image address may be shown as a picture (same site or an allowed image host). */
  showImage: (src: string) => boolean;
}

const RICH_HELP =
  "Leave a blank line between paragraphs. Start a line with ## for a heading, - or 1. for a list, or > for a quote. **bold**, *italic*, `code`, [words of a link](/contact).";
const LINK_HELP = "A page on this site, like /contact, or a full address that starts with https://. tel: and mailto: work too.";

/** One form field for a prop, with its label, hint, and error, linked by id. */
export function fieldHtml(f: FieldSpec, ctx: FieldContext): Html {
  const id = `f-${f.name}`;
  const name = fieldName(f.name);
  const shown = inputValue(f, ctx.value);
  const text = ctx.posted ?? shown.text;
  const hintId = `${id}-hint`;
  const errId = `${id}-err`;
  const hintText = [
    f.description,
    f.kind === "richtext" ? RICH_HELP : f.kind === "link" ? LINK_HELP : undefined,
    f.required || ctx.layout ? undefined : "Optional.",
  ]
    .filter(Boolean)
    .join(" ");
  const describedBy = [hintText ? hintId : "", ctx.error ? errId : ""].filter(Boolean).join(" ");
  const aria = html`${describedBy ? html` aria-describedby="${describedBy}"` : html``}${ctx.error ? html` aria-invalid="true"` : html``}`;
  const hint = hintText ? html`<p class="hint" id="${hintId}">${hintText}</p>` : html``;
  const err = ctx.error ? html`<p class="err" id="${errId}">${ctx.error}</p>` : html``;
  const req = f.required ? html` required` : html``;
  const label = html`<label for="${id}">${f.label}</label>`;
  switch (f.kind) {
    case "text":
      return html`<div class="field">
        ${label}${hint}${err}<input
          type="text"
          id="${id}"
          name="${name}"
          value="${text}"
          ${f.max ? html` maxlength="${f.max}"` : html``}${req}${aria}
        />
      </div>`;
    case "longtext":
      return html`<div class="field">
        ${label}${hint}${err}<textarea id="${id}" name="${name}" rows="3" ${f.max ? html` maxlength="${f.max}"` : html``}${req}${aria}>
${text}</textarea>
      </div>`;
    case "link":
      return html`<div class="field">
        ${label}${hint}${err}<input
          type="text"
          id="${id}"
          name="${name}"
          value="${text}"
          list="site-paths"
          inputmode="url"
          autocomplete="off"
          ${req}${aria}
        />
      </div>`;
    case "image": {
      const src = typeof ctx.value === "string" ? ctx.value : "";
      const address = html`<input type="text" id="${id}" name="${name}" value="${text}" autocomplete="off" ${aria} />`;
      return html`<fieldset class="field">
        <legend>${f.label}</legend>
        ${hint}${err}
        ${src && ctx.showImage(src) ? html`<img class="preview-img" src="${src}" alt="The photo now. A new one shows here after you preview or publish it." />` : html``}
        ${
          ctx.uploads
            ? html`<label for="${id}-file">Choose a new photo (PNG, JPEG, WebP, or GIF)</label>
                <input type="file" id="${id}-file" name="f.${f.name}" accept="image/png,image/jpeg,image/webp,image/gif" />
                <details ${ctx.error ? html`open` : html``}>
                  <summary>Or use a photo's web address</summary>
                  <label for="${id}">Web address of the photo</label>
                  ${address}
                </details>`
            : html`<label for="${id}">Web address of the photo</label> ${address}`
        }
      </fieldset>`;
    }
    case "richtext":
      return html`<div class="field">
        ${label}${hint}${err}
        ${
          shown.lossless
            ? html``
            : html`<p class="warn" id="${id}-lossy">
                This text has formatting this box cannot show. It stays as it is while you leave the box alone. If you change the text,
                saving replaces it with what you see here.
              </p>`
        }
        <textarea id="${id}" name="${name}" rows="8" ${req}${aria}>${text}</textarea>
      </div>`;
    case "enum":
      return html`<div class="field">
        ${label}${hint}${err}<select id="${id}" name="${name}" ${req}${aria}>
          ${f.required ? html`` : html`<option value="">${f.default !== undefined ? `Usual (${optionLabel(String(f.default))})` : "Not set"}</option>`}
          ${(f.options ?? []).map((o) =>
            o === text
              ? html`<option value="${o}" selected>${optionLabel(o)}</option>`
              : html`<option value="${o}">${optionLabel(o)}</option>`,
          )}
        </select>
      </div>`;
    case "boolean":
      return html`<div class="field check">
        ${hint}${err}<input type="checkbox" id="${id}" name="${name}" value="true" ${text === "true" ? html` checked` : html``}${aria} />
        ${label}
      </div>`;
    case "number":
      return html`<div class="field">
        ${label}${hint}${err}<input
          type="number"
          id="${id}"
          name="${name}"
          value="${text}"
          ${f.min !== undefined ? html` min="${f.min}"` : html``}${f.max !== undefined ? html` max="${f.max}"` : html``}
          step="${f.integer ? "1" : "any"}"
          ${req}${aria}
        />
      </div>`;
    case "unsupported": {
      const json = ctx.value === undefined ? "" : JSON.stringify(ctx.value);
      return html`<div class="field">
        <p><strong>${f.label}</strong></p>
        <p class="hint">This cannot be changed here. Ask whoever looks after your site, or an AI assistant you connected.</p>
        ${json ? html`<p class="meta"><code>${json.length > 300 ? `${json.slice(0, 300)}…` : json}</code></p>` : html``}
      </div>`;
    }
  }
}

/** The site's paths, offered by every link field. */
export const pathList = (paths: readonly string[]) =>
  html`<datalist id="site-paths">${paths.map((p) => html`<option value="${p}"></option>`)}</datalist>`;
