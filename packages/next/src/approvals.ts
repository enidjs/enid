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
 * - Each change shows the old and new value of everything it changes (change-values.ts), read by the
 *   graph service for this person, so nobody sees a value they may not read. A change too long for
 *   the list has its buttons on its own page, /_enid/approvals/<id>, under all of its values; one too
 *   long for a page has them on its last. A change with a value hidden as a secret has no button that
 *   approves or publishes it: nobody is asked to put live what they were not shown.
 * - Backend writes (B1-5b) are shown in their operation's sentence, filled from the validated input
 *   by a template, escaped like the rest. Approving one sends it to the backend once; the connector
 *   service decides it (policy.manage, step-up for a delete), and the page says Enid cannot undo it.
 */
import { parseConnectedAgent, type MemoryEntry } from "@enidjs/core";
import type { AgentListing, BackendOperationView, ChangeSetSummary, FrameworkCheck } from "@enidjs/server";
import type { ChangedParts } from "./change-parts";
import { renderChanges, shownText, VIEW_LIMITS } from "./change-values";
import { DRAFT_PREFIX } from "./editor-draft";
import { html, Html } from "./html";

export { esc, html, Html } from "./html";

/** One change set on the page, with what it changes. */
export interface ApprovalsItem {
  cs: ChangeSetSummary;
  /** Its old and new values, or null when they could not be read. */
  changed: ChangedParts | null;
  /** Proposed with an operator token: by the CLI or a connected assistant, in that person's name. */
  byToken: boolean;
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

const STYLE = `body{font:15px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:960px;margin:0 auto;padding:24px 16px}h1{font-size:22px;margin:0 0 4px}
.who{color:#555;margin:0 0 16px}.notice{padding:10px 12px;border-radius:6px;margin:0 0 16px}
.done{background:#e8f5e9}.error{background:#fdecea}.row{background:#fff;border:1px solid #ddd;border-radius:8px;padding:14px 16px;margin:0 0 12px}
.intent{font-weight:600;margin:0 0 6px;overflow-wrap:anywhere}.meta{color:#555;font-size:13px;margin:0 0 8px;overflow-wrap:anywhere}
.taint{background:#fff4e5;border-left:4px solid #e65100;padding:6px 10px;margin:0 0 8px;font-size:14px}
ul{margin:0 0 8px;padding-left:20px}li{overflow-wrap:anywhere}.warning{color:#8a5300}.err{color:#b00020}
form{display:inline-block;margin:4px 8px 0 0}input[type=text]{width:220px;max-width:100%}button{padding:4px 10px}
.memory h2,.backend h2{font-size:18px;margin:24px 0 8px}.data{font:12px/1.4 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:0 0 6px}
.agents h2{font-size:18px;margin:24px 0 8px}.status{display:inline-block;font-size:12px;padding:1px 8px;border-radius:999px;background:#eee;margin-left:6px}
.status-ready{background:#e8f5e9}.status-checks_only{background:#e3f2fd}.status-needs_model,.status-stopped,.status-frozen,.status-unknown_agent{background:#fff4e5}
.waiting h2,.approved h2{font-size:18px;margin:24px 0 8px}h3.intent{font-size:15px}h4{font-size:14px;margin:10px 0 4px}.part{font-size:14px;margin:8px 0 4px}
.what{color:#555;font-weight:400;font-size:13px}code{font:12px/1.4 ui-monospace,monospace;overflow-wrap:anywhere}
.changes dl{margin:0 0 8px;padding-left:10px;border-left:2px solid #ddd}.changes dt{font-weight:600;font-size:13px;margin:6px 0 2px;overflow-wrap:anywhere}.changes dd{margin:0 0 4px}
.side{color:#555;font-size:12px}.val{font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;background:#f6f6f6;padding:4px 8px;border-radius:4px}
.val ul{margin:0;padding-left:16px;white-space:normal}.val li{white-space:pre-wrap}.val details{white-space:normal}.val .val{background:none;padding:4px 0}
del{background:#fdd8d4}ins{background:#cdeccf}.odd{background:#ffe0b2;color:#7a2e00}.note,.aside{color:#555;font-weight:400}.changes summary{cursor:pointer;color:#0b57d0}
button.main{background:#1a1a1a;color:#fff;border:1px solid #1a1a1a;border-radius:4px;padding:8px 14px}
.digest{color:#555;font-size:13px;margin:16px 0 0}.ask{display:block;margin:0 0 16px}.ask textarea{display:block;width:100%;max-width:640px}`;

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

/** One change set; `page` when it is on a page of its own, and which of its pages to show. */
function row(item: ApprovalsItem, model: RowModel, page?: number): Html {
  const { cs } = item;
  const id = encodeURIComponent(cs.id);
  const may = model.mayAct.has(cs.id);
  const later = model.afterSignIn.has(cs.id);
  // Someone who may only look at what a tainted run wrote does not see contact details it may have read.
  const text = { hideContacts: cs.tainted && !may && !later };
  const shown = item.changed
    ? renderChanges(item.changed, { ...text, ...(page === undefined ? { limits: VIEW_LIMITS.list } : { limits: VIEW_LIMITS.one, page }) })
    : null;
  const token = html`<input type="hidden" name="csrf" value="${model.csrf}" />`;
  const about = html`aria-describedby="cs-${id}"`;
  const button = (verb: string, label: string, main = false) =>
    html`<form method="post" action="/_enid/approvals/${id}/${verb}">
      ${token}<button type="submit" ${main ? html`class="main"` : ""} ${about}>${label}</button>
    </form>`;
  const reject = (kind: "wrong" | "not_now", label: string) =>
    html`<form method="post" action="/_enid/approvals/${id}/reject">
      ${token}<input
        type="text"
        name="reason"
        required
        maxlength="500"
        placeholder="Why"
        aria-label="Why, to ${label.toLowerCase()}"
      /><input type="hidden" name="kind" value="${kind}" /><button type="submit" ${about}>${label}</button>
    </form>`;
  const open = cs.status === "awaiting_approval" || cs.status === "approved";
  const buttons = !open
    ? html`<p><strong>${CLOSED[cs.status] ?? `This change is ${cs.status}.`}</strong></p>`
    : model.frozen
      ? html`<p class="meta">The site is frozen: nothing can be approved or published until an owner unfreezes it (enid unfreeze).</p>`
      : !may && !later
        ? html`<p class="meta">You may look; approving needs an owner, admin, or editor allowed to publish this change.</p>`
        : !shown || (shown.cut && page === undefined)
          ? html`<p><a href="/_enid/approvals/${id}">Read the whole change to decide</a></p>`
          : html`${later ? html`<p class="meta">This one needs a recent sign-in: you are asked to sign in again, and come back here.</p>` : ""}
            ${
              shown.hidden
                ? html`<p class="err">
                    Part of what this change would publish looks like a secret and is hidden, so it cannot be approved or published here.
                    Reject it, and ask for it again without that part: a site uses a secret by its name, and never holds it.
                  </p>`
                : shown.page < shown.pages
                  ? ""
                  : cs.status === "approved"
                    ? button("publish", "Publish", true)
                    : html`${button("approve-and-publish", "Approve and publish", true)} ${button("approve", "Approve")}`
            }
            ${button("preview", "Preview")} ${reject("wrong", "Reject as wrong")} ${reject("not_now", "Reject as not now")}`;
  const connected = cs.actor.type === "external-agent" && parseConnectedAgent(cs.actor.id) !== null;
  return html`<section class="row">
    <h3 class="intent" id="cs-${id}">${shownText(cs.intent, text)}</h3>
    <p class="meta">
      <a href="/_enid/approvals/${id}">${cs.id}</a> · proposed by
      ${proposer(cs.actor)}${item.byToken && !connected ? ", with an operator token (the CLI or an assistant)" : ""} ·
      ${cs.classification.riskClass}, rung ${cs.classification.rung}${cs.classification.destructive ? ", destructive" : ""} ·
      ${cs.createdAt}
    </p>
    ${
      cs.tainted
        ? html`<p class="taint">
            ${connected ? "Proposed by an agent outside this site, which may have read anything." : "Proposed by a run that read untrusted content."}
            Only a person may approve it; check every word.
          </p>`
        : html``
    }
    ${cs.status === "approved" && cs.intent.startsWith(DRAFT_PREFIX) ? html`<p class="meta">A draft in the site editor: whoever is making it may not have finished.</p>` : ""}
    ${
      shown
        ? html`<div class="changes">${shown.html}</div>`
        : html`<p class="warning">The old and new values could not be read just now. Open it again in a moment.</p>
            <ul>
              ${cs.changes.map((c) => html`<li>${shownText(c, text)}</li>`)}
            </ul>`
    }
    ${
      shown && page !== undefined
        ? pagesOf(id, shown.page, shown.pages)
        : shown?.cut
          ? html`<p class="warning">
              ${shown.cut} more ${shown.cut === 1 ? "value is" : "values are"} not shown here.
              <a href="/_enid/approvals/${id}">See the whole change</a>.
            </p>`
          : html``
    }
    ${
      cs.findings.items.length
        ? html`<ul>
            ${cs.findings.items.map((f) => html`<li class="${f.level === "error" ? "err" : "warning"}">${f.level}: ${f.code}: ${shownText(f.message, text)}</li>`)}
          </ul>`
        : html`<p class="meta">No findings.</p>`
    }
    ${buttons}
  </section>`;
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

/** Who proposed a change, in words: a connected agent by its name and the person it acts for. */
function proposer(actor: { type: string; id: string }): Html {
  const agent = actor.type === "external-agent" ? parseConnectedAgent(actor.id) : null;
  return agent
    ? html`<strong>${shownText(agent.agent)}</strong>, an agent connected by ${shownText(agent.user)}`
    : html`${actor.type} ${shownText(actor.id)}`;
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
          ${
            model.ask
              ? html`<form method="post" action="/_enid/approvals/ask" class="ask">
                  <input type="hidden" name="csrf" value="${model.csrf}" /><label
                    >Ask the Site Manager <textarea name="task" required maxlength="4000" rows="2"></textarea></label
                  ><label
                    ><input type="checkbox" name="dryRun" value="true" checked /> Dry run: show what it would propose, and propose
                    nothing</label
                  ><button type="submit">Ask</button>
                </form>`
              : html``
          }
          <div class="waiting">
            <h2>Waiting for a person</h2>
            ${model.items.length ? model.items.map((i) => row(i, model)) : html`<p>Nothing is waiting for a person.</p>`}
            ${model.next ? html`<p>Only ${model.items.length} are shown here. <a href="/_enid/approvals?cursor=${encodeURIComponent(model.next)}">Older</a></p>` : html``}
          </div>
          ${approvedSection(model)}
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
            ${model.digestDelivered ? "The daily digest is sent through the app's enid.digest handler." : "The daily digest is stored but not sent: the app has no enid.digest handler. Read it at /_enid/api/digests."}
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
          <h1>One change</h1>
          <p class="who">Signed in as ${model.who}. <a href="/_enid/approvals">All approvals</a></p>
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
