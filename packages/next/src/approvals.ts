/**
 * The approvals page (BUILD_PLAN M4-5; design E6): what waits for a person, one row per change set,
 * server-rendered at /_enid/approvals.
 *
 * Security (security-critical; review focus 5):
 * - Every string from a change set (intent, ids, findings, the actor) is text: each value passes
 *   through esc(), and the page is built only from html`` templates whose interpolations are
 *   escaped unless they are already Html. There is no other way in (AGENTS.md rule 12).
 * - The buttons are plain form posts, each carrying the per-session token in a hidden field; the
 *   site checks it against the __Host-enid-csrf cookie and the Origin (checkFormToken).
 * - Who may use it, and what each button does, is decided by the change-set service through
 *   decide(), as for the API. The page only hides buttons from a viewer.
 * - The response forbids framing and caching, and sets a Content-Security-Policy with no script.
 * - What agents remember (M4-15) is text a model or a person wrote: shown escaped like the rest.
 *   Editing or forgetting an entry is a form post decided by the memory service (agents.manage).
 * - Each change says what it does in plain words (change-summary.ts, worked out from its values, never
 *   from what the proposer says), and holds the old and new value of everything it changes
 *   (change-values.ts), read by the graph service for this person, so nobody sees a value they may not
 *   read. A short change shows them all. A long one is only summed up in the list, and is decided on
 *   its own page, /_enid/approvals/<id>, which holds every value: what is unusual, or that the summary
 *   does not know, in view, and the rest behind controls that need no script and say what they hold.
 *   One too long for a page has its buttons on its last. A change with a value hidden as a secret has
 *   no button that approves or publishes it: nobody is asked to put live what the page cannot show.
 * - Backend writes (B1-5b) are shown in their operation's sentence, filled from the validated input
 *   by a template, escaped like the rest. Approving one sends it to the backend once; the connector
 *   service decides it (policy.manage, step-up for a delete), and the page says Enid cannot undo it.
 */
import type { MemoryEntry } from "@enidjs/core";
import type { AgentListing, BackendOperationView, ChangeSetSummary, FrameworkCheck } from "@enidjs/server";
import type { ChangedParts } from "./change-parts";
import { summarize, type PageNow } from "./change-summary";
import { renderChanges, shownText, VIEW_LIMITS } from "./change-values";
import { DRAFT_PREFIX } from "./editor-draft";
import { html, Html } from "./html";

export { esc, html, Html } from "./html";

/** One change set on the page, with what it changes. */
export interface ApprovalsItem {
  cs: ChangeSetSummary;
  /** Its old and new values, or null when they could not be read. */
  changed: ChangedParts | null;
  /** The pages it touches, as they are now, by id. */
  pages?: ReadonlyMap<string, PageNow>;
  /** Proposed with an operator token: by the CLI or a connected assistant, in that person's name. */
  byToken: boolean;
  /** Proposed by a connected agent: the name it gives itself, and the person it acts for. */
  agent?: { name: string; person: { id: string } } | null;
}

export interface ApprovalsModel {
  /** The signed-in person. */
  who: string;
  /** This request's nonce from Enid's proxy, whose policy admits only styles that carry it. */
  nonce?: string | undefined;
  /** The change sets this person may decide, as decide() decides (the page shows their buttons only). */
  mayAct: ReadonlySet<string>;
  /** The ones they may decide once they have signed in again. */
  afterSignIn: ReadonlySet<string>;
  /** The kill switch is on: nobody may decide anything. */
  frozen: boolean;
  /** What waits for a person, newest first. */
  items: readonly ApprovalsItem[];
  /** The next page's cursor, if any. */
  next: string | null;
  /** What is approved and not published, newest first, and the next page's cursor. */
  approved: { items: readonly ApprovalsItem[]; next: string | null };
  /** The per-session token for the forms. */
  csrf: string;
  /** A notice to show at the top (the result of the last action), as text. */
  notice?: ApprovalsNotice;
  /** Whether the daily digest is delivered: false when the app has no enid.digest handler. */
  digestDelivered: boolean;
  /** Show the box that asks the Site Manager (M4-3). Starting a run is decided again when it is asked. */
  ask?: boolean;
  /** What agents with memory on remember (M4-15), when this person may read it. */
  memory?: readonly MemoryEntry[];
  /** Backend writes (B1-5b), when the app has connectors and this person may read them; unavailable when they could not be read. */
  backend?: BackendModel | { unavailable: true };
  /** The installed agents and the framework's checks, when this person may read the graph. */
  agents?: { agents: readonly AgentListing[]; checks: readonly FrameworkCheck[]; model: boolean };
}

export interface ApprovalsNotice {
  kind: "done" | "error";
  text: string;
  /** The change set it is about, to link to. */
  about?: string;
}

export interface BackendModel {
  /** Writes waiting for a person, newest first. */
  pending: readonly BackendOperationView[];
  /** The next page's cursor, if any. */
  next: string | null;
  /** What this person may do with each pending write, as the connector service decides it (buttons only). */
  mayAct: ReadonlyMap<string, "approve" | "step_up" | "reject">;
  /** Writes whose outcome is unknown: uncertain, or started and never ended. */
  unsettled: readonly BackendOperationView[];
}

const STYLE = `*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:760px;margin:0 auto;padding:24px 16px 48px}h1{font-size:26px;line-height:1.25;margin:0 0 4px;overflow-wrap:anywhere}h2{font-size:19px;margin:32px 0 10px}h2.first{margin-top:0}
a{color:#0b57d0}a:focus-visible,button:focus-visible,input:focus-visible,textarea:focus-visible,summary:focus-visible{outline:3px solid #f9a825;outline-offset:2px}
.who{color:#555;font-size:14px;margin:0 0 16px}.lead{font-size:18px;margin:0 0 16px}.notice{padding:12px 16px;border-radius:10px;margin:0 0 16px}
.done{background:#e6f4ea}.error{background:#fdecea}.row{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:0 0 16px}
.row h3{font-size:17px;margin:0 0 6px;overflow-wrap:anywhere}.meta{color:#555;font-size:14px;margin:0 0 10px;overflow-wrap:anywhere}.intent{overflow-wrap:anywhere;margin:0 0 10px}
.taint,.warning{background:#fff4e5;border-left:4px solid #e65100;padding:10px 12px;margin:0 0 12px}.err{background:#fdecea;border-left:4px solid #b3261e;padding:10px 12px;margin:0 0 12px}
ul{margin:0 0 10px;padding-left:22px}li{overflow-wrap:anywhere;margin:0 0 4px}ul.does li{margin:0 0 8px}
form{margin:0}label{display:block;font-weight:600}input[type=text],textarea{font:inherit;width:100%;padding:8px 10px;border:1px solid #888;border-radius:8px;margin:4px 0 10px}
input[type=checkbox]{width:20px;height:20px;margin:0 8px 0 0;vertical-align:-4px}label.tick{font-weight:400;margin:0 0 10px}
button,a.button{font:inherit;display:inline-block;min-height:44px;padding:9px 18px;border:1px solid #888;border-radius:8px;background:#fff;color:#1a1a1a;text-decoration:none;cursor:pointer}
button.main,a.main{background:#0b57d0;border-color:#0b57d0;color:#fff}button.no{border-color:#b3261e;color:#b3261e}
summary{cursor:pointer;color:#0b57d0;padding:10px 0}.act{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;margin:12px 0 0}.act details{flex:1 1 100%}.act details form{margin:0 0 12px}
.act p{margin:0 0 8px}.bar{background:#fff;border:2px solid #0b57d0;border-radius:10px;padding:16px;margin:0 0 16px}.bar .act{margin:0}
.name,.said{background:#eef2f8;border-radius:4px;padding:1px 5px;overflow-wrap:anywhere;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.check{border-top:1px solid #eee;padding:12px 0 4px}.check:first-of-type{border-top:0;padding-top:0}.check h3{font-size:16px;margin:0 0 4px}.check p{margin:0 0 6px}
details.page{border-top:1px solid #eee}details.page:first-of-type{border-top:0}details.page h4{font-size:14px;color:#555;margin:8px 0 4px}.words li{white-space:pre-wrap;margin:0 0 6px}
.data{font:14px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:0 0 6px}code{font:14px/1.4 ui-monospace,monospace;overflow-wrap:anywhere}
.status{display:inline-block;font-size:14px;font-weight:400;padding:1px 10px;border-radius:999px;background:#eee;margin-left:8px}.status-ready{background:#e6f4ea}
.status-needs_model,.status-stopped,.status-frozen,.status-unknown_agent{background:#fff4e5}
.node h4{font-size:16px;margin:12px 0 4px}.part{margin:8px 0 4px}.what{color:#555;font-weight:400;font-size:14px}
.changes dl{margin:0 0 8px;padding-left:12px;border-left:2px solid #ddd}.changes dt{font-weight:600;font-size:14px;margin:8px 0 2px;overflow-wrap:anywhere}.changes dd{margin:0 0 4px}
.side{color:#555;font-size:14px}.val{white-space:pre-wrap;overflow-wrap:anywhere;background:#f6f6f6;padding:6px 10px;border-radius:6px}
.val ul{margin:0;padding-left:16px;white-space:normal}.val li{white-space:pre-wrap}.val details{white-space:normal}.val .val{background:none;padding:4px 0}
del{background:#fdd8d4}ins{background:#cdeccf;text-decoration:none}.odd{background:#ffe0b2;color:#7a2e00}.note,.aside{color:#555;font-weight:400}.digest{color:#555;font-size:14px;margin:24px 0 0}`;

const styles = (nonce: string | undefined) =>
  html`<style ${nonce ? html`nonce="${nonce}"` : ""}>
    ${new Html(STYLE)}
  </style>`;

type RowModel = Pick<ApprovalsModel, "mayAct" | "afterSignIn" | "frozen" | "csrf" | "nonce">;

/** What a closed change set's own page says instead of buttons. */
const CLOSED: Partial<Record<ChangeSetSummary["status"], string>> = {
  published: "This change was published.",
  rolled_back: "This change was published, and rolled back since.",
  rejected: "This change was rejected.",
  conflict: "Another change to the same part of the site went live first, so this one was not published. Ask for it to be proposed again.",
  invalid: "This change does not fit the site as it is, so it cannot be published. Ask for it to be proposed again.",
};

/** The pages of a change too long for one, and which this is. */
function pagesOf(id: string, page: number, pages: number): Html {
  if (pages === 1) return html``;
  const to = (n: number, label: string) => html`<a href="/_enid/approvals/${id}?page=${n}">${label}</a>`;
  const others = pages === 2 ? "Page 1 goes" : `Pages 1 to ${pages - 1} go`;
  return html`<p class="warning">
    Page ${page} of ${pages}.
    ${page < pages ? "The buttons to approve and publish are on the last page, after every value." : `${others} live with it too: read them before you decide.`}
    ${page > 1 ? to(page - 1, "Previous page") : ""} ${page < pages ? to(page + 1, "Next page") : ""}
  </p>`;
}

/** When something happened, for a person: "25 December 2026, 13:00 UTC". */
export function when(iso: string): Html {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return html`${iso}`;
  const said = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" })
    .format(at)
    .replace(" at ", ", ");
  return html`<time datetime="${at.toISOString()}">${said} UTC</time>`;
}

/** What the proposer says a change does: said to be that, and drawn so that no words in it pass for the page's own. */
const described = (cs: ChangeSetSummary, text: { hideContacts: boolean }): Html =>
  html`Described as: <span class="said" id="cs-${encodeURIComponent(cs.id)}">“${shownText(cs.intent.replace(/[“”]/g, '"'), text)}”</span>`;

/** Who a change came from, in words. The name an agent gives itself is said to be that. */
function from(item: ApprovalsItem): Html {
  const { cs } = item;
  if (item.agent)
    return html`From an AI assistant that calls itself “${shownText(item.agent.name)}”, connected by ${shownText(item.agent.person.id)}`;
  if (cs.actor.type === "delegate") return html`From an AI assistant connected to this site (${shownText(cs.actor.id)})`;
  if (cs.actor.type === "agent") return html`From this site's own assistant ${shownText(cs.actor.id)}`;
  if (cs.actor.type !== "user") return html`From ${cs.actor.type} ${shownText(cs.actor.id)}`;
  return html`From ${shownText(cs.actor.id)}${item.byToken ? ", sent by a tool or assistant that uses their key" : ""}`;
}

/** What Enid's checks say, in words, where the check's own words are for a developer. */
const FINDINGS: Readonly<Record<string, string>> = {
  "visual.review": "This changes how pages look. Look at them with “See it first” before you publish.",
};

/** What the checks found. The codes are under Technical details. */
function findings({ cs, pages }: ApprovalsItem, text: { hideContacts: boolean }): Html {
  const { items } = cs.findings;
  const said = (f: (typeof items)[number]) => {
    // The check names the page by its id.
    const title = pages?.get(/"([^"]{1,200})"/.exec(f.message)?.[1] ?? "")?.title;
    if (f.code === "page.mostly_removed" && title?.trim())
      return html`Most of what is on <b class="name">${shownText(title.slice(0, 120), text)}</b> today goes away. If the page is being
        rebuilt, that is expected.`;
    return Object.hasOwn(FINDINGS, f.code) ? FINDINGS[f.code] : shownText(f.message, text);
  };
  if (!items.length) return html`<p class="meta">Enid's checks found nothing wrong.</p>`;
  return html`${items.map((f) =>
    f.level === "error"
      ? html`<p class="err"><strong>This has to be fixed first:</strong> ${shownText(f.message, text)}</p>`
      : html`<p class="warning">${said(f)}</p>`,
  )}`;
}

/** What only a developer, or someone reporting a problem, needs. */
function technical(item: ApprovalsItem, text: { hideContacts: boolean }): Html {
  const { cs } = item;
  return html`<details>
    <summary>Technical details</summary>
    <ul class="meta">
      <li>Change <code>${cs.id}</code></li>
      <li>
        Proposed by
        ${item.agent ? html`a connected agent, for ${shownText(item.agent.person.id)}` : html`${cs.actor.type} ${shownText(cs.actor.id)}`}${
          item.byToken && cs.actor.type !== "delegate" ? ", with an operator token (the CLI or a connected assistant)" : ""
        }
      </li>
      <li>${cs.classification.riskClass}, rung ${cs.classification.rung}${cs.classification.destructive ? ", destructive" : ""}</li>
      ${cs.findings.items.map((f) => html`<li>${f.level}: ${f.code}: ${shownText(f.message, text)}</li>`)}
    </ul>
  </details>`;
}

/** One change set; `page` when it is on a page of its own, and which of its pages to show. */
function row(item: ApprovalsItem, model: RowModel, page?: number): Html {
  const { cs } = item;
  const id = encodeURIComponent(cs.id);
  const own = page !== undefined;
  const may = model.mayAct.has(cs.id);
  const later = model.afterSignIn.has(cs.id);
  // Someone who may only look at what a tainted run wrote does not see contact details it may have read.
  const text = { hideContacts: cs.tainted && !may && !later };
  const plain = item.pages ?? new Map<string, PageNow>();
  const inList = item.changed ? renderChanges(item.changed, { ...text, limits: VIEW_LIMITS.list, plain }) : null;
  const one = (o: { plain?: typeof plain }) =>
    item.changed ? renderChanges(item.changed, { ...text, limits: VIEW_LIMITS.one, page, ...o }) : null;
  const shown = own ? one({ plain }) : inList;
  const summary = item.changed ? summarize(item.changed, item.pages ?? new Map(), text) : null;
  /** Too long to read at a glance: summed up, with every value on its own page. */
  const long = (inList?.cut ?? 0) > 0;
  const token = html`<input type="hidden" name="csrf" value="${model.csrf}" />`;
  const about = html`aria-describedby="cs-${id}"`;
  const button = (verb: string, label: string, main = false) =>
    html`<form method="post" action="/_enid/approvals/${id}/${verb}">
      ${token}<button type="submit" ${main ? html`class="main"` : ""} ${about}>${label}</button>
    </form>`;
  const preview = html`<a class="button" href="/_enid/approvals/${id}/preview" target="_blank" rel="noopener" ${about}>See it first</a>`;
  const reject = html`<form method="post" action="/_enid/approvals/${id}/reject">
    ${token}<label>Why not? <input type="text" name="reason" required maxlength="500" /></label>
    <button type="submit" class="no" name="kind" value="wrong" ${about}>Reject: it is wrong</button>
    <button type="submit" name="kind" value="not_now" ${about}>Reject: not now</button>
  </form>`;
  const open = cs.status === "awaiting_approval" || cs.status === "approved";
  const deciding = open && !model.frozen && (may || later) && shown !== null && (own || !long);
  const live = deciding && !shown.hidden && shown.page === shown.pages;
  const buttons = !open
    ? html`<p><strong>${CLOSED[cs.status] ?? `This change is ${cs.status}.`}</strong></p>`
    : model.frozen
      ? html`<p class="warning">This site is frozen: nothing can be approved or published until an owner unfreezes it (enid unfreeze).</p>`
      : !may && !later
        ? html`<p class="meta">You may look; approving needs an owner, admin, or editor allowed to publish this change.</p>`
        : !deciding
          ? html`<p><a class="button main" href="/_enid/approvals/${id}">Open this change to decide</a></p>`
          : html`${later ? html`<p class="meta">You will be asked to sign in again first, and then come back here.</p>` : ""}
              ${
                shown.hidden
                  ? html`<p class="err">
                      Part of what this change would publish looks like a secret and is hidden, so it cannot be approved or published here.
                      Reject it, and ask for it again without that part: a site uses a secret by its name, and never holds it.
                    </p>`
                  : ""
              }
              <div class="act">
                ${live ? (cs.status === "approved" ? button("publish", "Publish", true) : button("approve-and-publish", "Approve and publish", true)) : ""}
                ${preview}
                <details>
                  <summary>${live && cs.status !== "approved" ? "Reject it, or approve it for later" : "Reject it"}</summary>
                  ${live && cs.status !== "approved" ? html`${button("approve", "Approve, publish later")}` : ""} ${reject}
                </details>
              </div>`;
  const values = shown
    ? html`<div class="changes">${shown.html}</div>`
    : html`<p class="warning">The old and new values could not be read just now. Open it again in a moment.</p>
        <ul>
          ${cs.changes.map((c) => html`<li>${shownText(c, text)}</li>`)}
        </ul>`;
  const taint = cs.tainted
    ? html`<p class="taint">
        ${
          cs.actor.type === "delegate"
            ? "Written by an assistant from outside this site."
            : "The assistant that wrote this had read text from outside your site, which may have tried to mislead it."
        }
        Read its words before you say yes.
      </p>`
    : html``;
  const draft =
    cs.status === "approved" && cs.intent.startsWith(DRAFT_PREFIX)
      ? html`<p class="meta">A draft in the site editor: whoever is making it may not have finished.</p>`
      : "";
  // Everything is on one page and read from its summary, unless it is short, or too long for a page.
  const folded = long && summary !== null && shown?.pages === 1;
  if (!own)
    return html`<section class="row">
      <h3>${summary ? summary.title : "A change to your site"}</h3>
      <p class="intent">${described(cs, text)}</p>
      <p class="meta">${from(item)} · ${when(cs.createdAt)} · <a href="/_enid/approvals/${id}">Open it on its own page</a></p>
      ${taint} ${draft} ${long ? (summary?.does ?? html`<p>It is too long to show here.</p>`) : html`${findings(item, text)} ${values}`}
      ${buttons}
    </section>`;
  // After everything to check, and not in view before it.
  const decide = deciding
    ? html`<section class="bar" aria-label="Decide">${buttons}</section>`
    : html`<section class="row">${buttons}</section>`;
  const check = summary?.check;
  return html`${taint} ${draft}
    <section class="row">
      <h2 class="first">What changes on your site</h2>
      ${summary ? summary.does : html`<p>See the values below.</p>`}
      <p class="meta">${described(cs, text)}</p>
    </section>
    <section class="row">
      <h2 class="first">Check before you decide</h2>
      ${findings(item, text)}
      ${
        check ??
        (summary
          ? html`<p>
              Enid also looked for links to other websites, contact details and hidden characters, and noticed none. That is a help, not a
              promise.
            </p>`
          : html`<p class="warning">
              Enid could not compare this change with your site just now, so it has not looked for links to other websites, contact details
              or hidden characters. Read every value yourself.
            </p>`)
      }
      ${
        folded && summary.closely
          ? html`<div class="check">
              <h3>Read these closely</h3>
              <p>Everything that changes on pages you already have, and in how your site works, before and after.</p>
              ${summary.closely}
            </div>`
          : ""
      }
    </section>
    ${
      folded
        ? html`${decide}
            ${
              summary.words.value.trim()
                ? html`<section class="row">
                    <h2 class="first">The words on each page</h2>
                    <p class="meta">Open a page to read its words here, or use “See it first” to see it as visitors would.</p>
                    ${summary.words}
                  </section>`
                : ""
            }
            <section class="row">
              <details>
                <summary>Every single value, for a developer</summary>
                <div class="changes">${one({})?.html}</div>
              </details>
              ${technical(item, text)}
            </section>`
        : html`<section class="row">
              <h2 class="first">Before and after</h2>
              ${values} ${shown ? pagesOf(id, shown.page, shown.pages) : ""}
            </section>
            ${decide}
            <section class="row">${technical(item, text)}</section>`
    }`;
}

const noticeHtml = (n: ApprovalsNotice | undefined): Html =>
  n
    ? html`<p class="notice ${n.kind}" role="${n.kind === "error" ? "alert" : "status"}">
        ${shownText(n.text)}${n.about ? html` <a href="/_enid/approvals/${encodeURIComponent(n.about)}">See the change</a>.` : ""}
      </p>`
    : html``;

function approvedSection(model: ApprovalsModel): Html {
  const { items, next } = model.approved;
  if (!items.length) return html``;
  return html`<div class="approved">
    <h2>Approved, not live yet</h2>
    <p class="meta">These are approved, and visitors do not see them until someone publishes them.</p>
    ${items.map((i) => row(i, model))}
    ${
      next
        ? html`<p>
            Only ${items.length} are shown here. <a href="/_enid/approvals?approved=${encodeURIComponent(next)}">Older approved changes</a>
          </p>`
        : html``
    }
  </div>`;
}

/** Who asked for a backend write, in words. */
const asker = (op: BackendOperationView) => `${op.actor.type} ${op.actor.id}${op.runId ? ` (run ${op.runId})` : ""}`;

function backendRow(op: BackendOperationView, model: ApprovalsModel, may: "approve" | "step_up" | "reject" | undefined): Html {
  const id = encodeURIComponent(op.id);
  const token = html`<input type="hidden" name="csrf" value="${model.csrf}" />`;
  const approve =
    may === "approve" || may === "step_up"
      ? html`<form method="post" action="/_enid/approvals/backend/${id}/approve">
          ${token}<button type="submit">${op.kind === "delete" ? "Approve and delete" : "Approve and send"}</button>
        </form>`
      : html``;
  const reject = may
    ? html`<form method="post" action="/_enid/approvals/backend/${id}/reject">
        ${token}<input type="text" name="reason" maxlength="500" placeholder="Why (optional)" /><button type="submit">Reject</button>
      </form>`
    : html`<p class="meta">You may look; only the site's owner or an admin decides a backend write.</p>`;
  return html`<section class="row">
    <p class="intent">${op.says ?? `${op.operation}: its sealed record does not open (its key is gone). Reject it, and ask again.`}</p>
    <p class="meta">
      ${op.id} · ${op.operation} · ${op.kind === "delete" ? "a delete" : "a write"} · asked by ${asker(op)} · ${op.createdAt}
    </p>
    ${op.tainted ? html`<p class="taint">Asked for by a run that read untrusted content. Check every word before you approve it.</p>` : html``}
    <p class="warning">
      ${
        op.kind === "delete"
          ? "Approving sends this delete to the backend once. Enid cannot undo it."
          : "Approving sends this to the backend once. Enid cannot undo it."
      }
      ${may === "step_up" ? " Approving a delete needs step-up: sign in again first." : ""}
    </p>
    ${op.input ? html`<p class="data">${JSON.stringify(op.input, null, 2)}</p>` : html``} ${approve}${reject}
  </section>`;
}

function unsettledRow(op: BackendOperationView): Html {
  const end = op.steps.find((s) => s.step === "uncertain") ?? op.steps.find((s) => s.step === "started");
  return html`<section class="row">
    <p class="intent">${op.says ?? op.operation}</p>
    <p class="meta">
      ${op.id} · ${op.operation} · asked by ${asker(op)} ·
      ${op.status === "uncertain" ? `uncertain since ${end?.at ?? op.createdAt}` : `started ${end?.at ?? op.createdAt} and never ended`}${
        end?.reason ? ` (${end.reason})` : ""
      }
    </p>
    <p class="warning">It may or may not have reached the backend. Check there; Enid does not repeat it.</p>
  </section>`;
}

function backendSection(b: BackendModel, model: ApprovalsModel): Html {
  return html`<div class="backend">
    <h2>Backend writes</h2>
    ${
      b.pending.length
        ? b.pending.map((op) => backendRow(op, model, b.mayAct.get(op.id)))
        : html`<p class="meta">No backend write is waiting for a person.</p>`
    }
    ${b.next ? html`<p><a href="/_enid/approvals?backend=${encodeURIComponent(b.next)}">Older backend writes</a></p>` : html``}
    ${
      b.unsettled.length
        ? html`<h2>Backend writes whose outcome is unknown</h2>
            ${b.unsettled.map((op) => unsettledRow(op))}`
        : html``
    }
  </div>`;
}

function memoryRow(e: MemoryEntry, csrf: string): Html {
  const id = encodeURIComponent(e.id);
  const token = html`<input type="hidden" name="csrf" value="${csrf}" />`;
  return html`<section class="row">
    <p class="meta">${e.agentNode} · ${e.kind} · written by ${e.source} · since ${e.validFrom}</p>
    ${e.tainted ? html`<p class="taint">Written while reading untrusted content: an agent that reads it is treated as tainted.</p>` : html``}
    <p class="data">${JSON.stringify(e.data)}</p>
    ${e.note ? html`<p>${e.note}</p>` : html``}
    <form method="post" action="/_enid/approvals/memory/${id}/edit">
      ${token}<input type="text" name="note" maxlength="500" value="${e.note ?? ""}" /><button type="submit">Save note</button>
    </form>
    <form method="post" action="/_enid/approvals/memory/${id}/forget">${token}<button type="submit">Forget</button></form>
  </section>`;
}

const STATUS_WORDS: Readonly<Record<AgentListing["status"], string>> = {
  ready: "Ready",
  checks_only: "Ready, without a model",
  needs_model: "Waiting for a model key",
  stopped: "Stopped",
  frozen: "Frozen",
  unknown_agent: "Not in this deployment",
};

function agentsSection(list: NonNullable<ApprovalsModel["agents"]>): Html {
  return html`<div class="agents">
    <h2>Agents</h2>
    ${
      list.agents.length
        ? list.agents.map(
            (a) =>
              html`<section class="row">
                <p class="intent">${a.agent}<span class="status status-${a.status}">${STATUS_WORDS[a.status]}</span></p>
                ${a.description ? html`<p>${a.description}</p>` : html``}
                <p class="meta">
                  ${a.node} · autonomy ${a.autonomy} · granted ${a.grants.length ? a.grants.join(", ") : "nothing"} · runs
                  ${a.runs.join("; ") || "never"}
                </p>
                <p class="meta">${a.note}</p>
              </section>`,
          )
        : html`<p class="meta">No agent is installed. Installing one is a change set an owner approves; see Agents in the docs.</p>`
    }
    <p class="meta">
      ${list.model ? "A model is configured." : "No model key is set: what needs no model still runs, and nothing spends tokens."} Always
      on, with no model: ${list.checks.map((c) => `${c.name} (${c.schedule})`).join(", ")}.
    </p>
  </div>`;
}

/** The whole page, as HTML text. */
export function renderApprovals(model: ApprovalsModel): string {
  const body = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>Approvals</title>
        ${styles(model.nonce)}
      </head>
      <body>
        <main>
          <h1>Approvals</h1>
          <p class="who">Signed in as ${model.who}.</p>
          ${noticeHtml(model.notice)}
          <div class="waiting">
            <h2>Waiting for a person</h2>
            ${model.items.length ? model.items.map((i) => row(i, model)) : html`<p>Nothing is waiting for a person.</p>`}
            ${model.next ? html`<p>Only ${model.items.length} are shown here. <a href="/_enid/approvals?cursor=${encodeURIComponent(model.next)}">Older</a></p>` : html``}
          </div>
          ${approvedSection(model)}
          ${
            model.ask
              ? html`<form method="post" action="/_enid/approvals/ask" class="ask row">
                  <h2 class="first">Ask for a change</h2>
                  <p class="meta">
                    The Site Manager is an AI assistant. It suggests changes, and nothing goes live before someone approves it here.
                  </p>
                  <input type="hidden" name="csrf" value="${model.csrf}" />
                  <label>What should change? <textarea name="task" required maxlength="4000" rows="2"></textarea></label>
                  <label class="tick"
                    ><input type="checkbox" name="dryRun" value="true" checked />Practice only: change nothing and send nothing here. Untick
                    this to get suggestions.</label
                  >
                  <button type="submit">Ask the Site Manager</button>
                </form>`
              : html``
          }
          ${
            model.backend
              ? "unavailable" in model.backend
                ? html`<div class="backend">
                    <h2>Backend writes</h2>
                    <p class="meta">Backend writes could not be read just now. Reload the page in a moment.</p>
                  </div>`
                : backendSection(model.backend, model)
              : html``
          }
          ${
            model.memory
              ? html`<div class="memory">
                  <h2>What agents remember</h2>
                  ${
                    model.memory.length
                      ? model.memory.map((e) => memoryRow(e, model.csrf))
                      : html`<p class="meta">Nothing. An agent remembers only when its install has memory on.</p>`
                  }
                </div>`
              : html``
          }
          ${model.agents ? agentsSection(model.agents) : html``}
          <p class="digest">
            ${model.digestDelivered ? "A summary of each day is sent to you." : html`A summary of each day is kept, and not emailed: whoever built this site has not set that up. <a href="/_enid/api/digests">Open the summaries</a>`}
          </p>
        </main>
      </body>
    </html>`;
  return body.value;
}

/** One change set on its own page, with every value it changes, in pages when it is long. */
export function renderApproval(item: ApprovalsItem, model: RowModel & Pick<ApprovalsModel, "who" | "notice">, page: number): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>One change · Approvals</title>
        ${styles(model.nonce)}
      </head>
      <body>
        <main>
          <p class="who"><a href="/_enid/approvals">All approvals</a></p>
          <h1>
            ${item.cs.status === "awaiting_approval" ? "Publish this change?" : item.cs.status === "approved" ? "Put this change live?" : "One change"}
          </h1>
          <p class="who">${from(item)} · ${when(item.cs.createdAt)}. You are signed in as ${model.who}.</p>
          ${noticeHtml(model.notice)} ${row(item, model, page)}
        </main>
      </body>
    </html>`.value;
}

/** A page holding one message, as text: a refusal or a sign-in prompt, with a link to act on it. */
export function renderApprovalsMessage(text: string, link?: { href: string; label: string }): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>Approvals</title>
        <style>
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <main>
          <h1>Approvals</h1>
          <p>${text}</p>
          ${link ? html`<p><a href="${link.href}">${link.label}</a></p>` : new Html("")}
        </main>
      </body>
    </html>`.value;
}

/** Response headers for the page: no cache, no framing, no script. */
export const APPROVALS_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Referrer-Policy": "same-origin",
};
