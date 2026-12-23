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
import { fieldName, inputValue, type FieldSpec } from "./editor-forms";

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
  /** One line per operation (describeOp). */
  changes: readonly string[];
  /** The draft's operations no longer apply to its base. */
  broken: boolean;
  /** The person's change sets that wait for someone else's approval. */
  waiting: readonly { id: string; intent: string }[];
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
.skip{position:absolute;left:-9999px}.skip:focus{left:8px;top:8px;background:#fff;padding:6px 10px;z-index:1}
header{background:#fff;border-bottom:1px solid #ddd}header .in{max-width:980px;margin:0 auto;padding:10px 16px;display:flex;flex-wrap:wrap;gap:8px 20px;align-items:center;justify-content:space-between}
nav ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:4px 16px}nav a[aria-current]{font-weight:700;color:#1a1a1a}
.who{color:#555;margin:0;font-size:14px}main{max-width:980px;margin:0 auto;padding:20px 16px 48px}main:focus{outline:none}
h1{font-size:24px;margin:0 0 12px}h2{font-size:19px;margin:24px 0 8px}h3{font-size:16px;margin:16px 0 6px}
.notice{padding:10px 14px;border-radius:6px;margin:0 0 16px}.done{background:#e6f4ea}.error{background:#fdecea}
.errors{border:3px solid #b3261e;padding:10px 16px;margin:0 0 16px;background:#fff}.errors h2{margin:0 0 6px;font-size:17px}
.bar{background:#fff;border:1px solid #ddd;border-radius:8px;padding:10px 14px;margin:0 0 16px}.bar p{margin:0 0 6px}
.card{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px 16px;margin:0 0 12px}
.row{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}.grow{flex:1 1 240px;overflow-wrap:anywhere}
.meta{color:#555;font-size:14px;overflow-wrap:anywhere}.warn{background:#fff4e5;border-left:4px solid #e65100;padding:6px 10px;margin:6px 0}
.field{margin:0 0 16px}.field label,.field legend{display:block;font-weight:600;margin:0 0 4px}.hint{color:#555;font-size:14px;margin:0 0 4px}
.field .err{color:#b3261e;font-weight:600;margin:0 0 4px}input[type=text],input[type=number],input[type=url],select,textarea{font:inherit;padding:6px 8px;border:1px solid #888;border-radius:4px;width:100%;max-width:640px}
textarea{min-height:5em}input[type=color]{width:64px;height:36px;padding:2px}.check label{display:inline;font-weight:400}
button{font:inherit;padding:6px 12px;border:1px solid #555;border-radius:4px;background:#fff;cursor:pointer}button.primary{background:#0b57d0;border-color:#0b57d0;color:#fff}
button.danger{border-color:#b3261e;color:#b3261e}form.inline{display:inline}fieldset{border:1px solid #ddd;border-radius:6px;margin:0 0 16px;padding:10px 14px}
table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
.preview-img{max-width:240px;max-height:160px;display:block;margin:0 0 6px;border:1px solid #ddd}ul.plain{list-style:none;padding:0;margin:0}
.visitor{border-left:4px solid #6750a4;padding-left:10px}code{background:#f1f1f1;padding:0 3px;border-radius:3px}`;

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
  ["theme", "/_enid/edit/theme", "Theme"],
  ["publish", "/_enid/edit/publish", "Publish"],
  ["leads", "/_enid/edit/leads", "Leads"],
];

/** A hidden field. */
export const hidden = (name: string, value: string) => html`<input type="hidden" name="${name}" value="${value}" />`;

/** The control fields every editor form posts: the session token and the draft it was made against. */
export const controls = (csrf: string, draft: string | null) => html`${hidden("csrf", csrf)}${hidden("draft", draft ?? "none")}`;

function draftBar(d: DraftBar, csrf: string | undefined): Html {
  const waiting = d.waiting.length
    ? html`<p>
        ${d.waiting.length === 1 ? "One change set waits" : `${d.waiting.length} change sets wait`} for approval by an owner or admin:
        <a href="/_enid/approvals">Approvals</a>.
      </p>`
    : html``;
  if (!d.id)
    return html`<section class="bar" aria-label="Unpublished changes">
      <p>No unpublished changes.</p>
      ${waiting}
    </section>`;
  const n = d.changes.length;
  return html`<section class="bar" aria-label="Unpublished changes">
    <p><strong>${n === 1 ? "1 unpublished change" : `${n} unpublished changes`}.</strong></p>
    ${
      d.broken
        ? html`<p class="warn">
            These changes no longer fit the site as it was when they were made. Discard them on the Publish page and make them again.
          </p>`
        : html``
    }
    <div class="row">
      ${
        csrf && !d.broken
          ? html`<form method="post" action="/_enid/edit/preview" class="inline">
              ${controls(csrf, d.id)}<button type="submit">Preview</button>
            </form>`
          : html``
      }
      <a href="/_enid/edit/publish">Review and publish</a>
    </div>
    ${waiting}
  </section>`;
}

/** A whole page, as HTML text. */
export function shell(s: Shell, body: Html): string {
  const errors = s.errors?.length
    ? html`<div class="errors" role="alert" tabindex="-1" id="errors" autofocus>
        <h2>There is a problem</h2>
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
          ${link ? html`<p><a href="${link.href}">${link.label}</a></p>` : html``}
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
  /** Whether an image address may be shown as a picture (same site or an allowed image host). */
  showImage: (src: string) => boolean;
}

const RICH_HELP =
  "A blank line between paragraphs. ## for a heading, - or 1. for a list, > for a quote, **bold**, *italic*, `code`, [text](/link).";

/** One form field for a prop, with its label, hint, and error, linked by id. */
export function fieldHtml(f: FieldSpec, ctx: FieldContext): Html {
  const id = `f-${f.name}`;
  const name = fieldName(f.name);
  const shown = inputValue(f, ctx.value);
  const text = ctx.posted ?? shown.text;
  const hintId = `${id}-hint`;
  const errId = `${id}-err`;
  const hintText = [f.description, f.kind === "richtext" ? RICH_HELP : undefined, f.required ? undefined : "Optional."]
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
      return html`<fieldset class="field">
        <legend>${f.label}</legend>
        ${hint}${err} ${src && ctx.showImage(src) ? html`<img class="preview-img" src="${src}" alt="The current image" />` : html``}
        <label for="${id}">Image address</label>
        <input type="text" id="${id}" name="${name}" value="${text}" autocomplete="off" ${aria} />
        ${
          ctx.uploads
            ? html`<label for="${id}-file">Or upload a new image (PNG, JPEG, WebP, or GIF)</label>
                <input type="file" id="${id}-file" name="f.${f.name}" accept="image/png,image/jpeg,image/webp,image/gif" />`
            : html``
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
                This text has formatting the editor cannot show. It stays as it is while you leave this box unchanged; if you change the
                text, saving replaces it with what you see here.
              </p>`
        }
        <textarea id="${id}" name="${name}" rows="8" ${req}${aria}>${text}</textarea>
      </div>`;
    case "enum":
      return html`<div class="field">
        ${label}${hint}${err}<select id="${id}" name="${name}" ${req}${aria}>
          ${f.required ? html`` : html`<option value="">${f.default !== undefined ? `Default (${String(f.default)})` : "None"}</option>`}
          ${(f.options ?? []).map((o) => (o === text ? html`<option value="${o}" selected>${o}</option>` : html`<option value="${o}">${o}</option>`))}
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
        <p class="hint">This field is changed with the CLI or an agent, not here.</p>
        ${json ? html`<p class="meta"><code>${json.length > 300 ? `${json.slice(0, 300)}…` : json}</code></p>` : html``}
      </div>`;
    }
  }
}

/** The site's paths, offered by every link field. */
export const pathList = (paths: readonly string[]) =>
  html`<datalist id="site-paths">${paths.map((p) => html`<option value="${p}"></option>`)}</datalist>`;
