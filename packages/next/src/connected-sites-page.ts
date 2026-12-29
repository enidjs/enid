/**
 * The owner's page for connections with other sites (M4-9) at /_enid/connected-sites, server-rendered:
 * who asks, what they could use here, what this site could use there, and one button to approve or
 * end it. No script; every value goes through html``, so text is text (AGENTS.md rule 12).
 *
 * What this site does is said in this site's words. The other site is named by the domain it proved;
 * its name for itself and what it says of its actions are quoted, and said to be its words (T-23).
 */
import type { DataClass, LinkedAction } from "@enidjs/core";
import type { LinkView } from "@enidjs/server";
import { html, Html } from "./html";

export interface ConnectedSitesNotice {
  kind: "done" | "error";
  text: string;
  link?: { href: string; label: string };
}
export interface PageContext {
  who: string;
  csrf: string;
  nonce: string | undefined;
  notice?: ConnectedSitesNotice;
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:720px;margin:0 auto;padding:24px 16px}h1{font-size:26px;margin:0 0 4px}h2{font-size:20px;margin:28px 0 10px}
.who{color:#555;margin:0 0 20px;font-size:14px}.card{background:#fff;border:1px solid #ddd;border-radius:8px;padding:14px 16px;margin:0 0 12px}
.card.asks{border-left:4px solid #0b57d0}h3{font-size:17px;margin:0 0 6px;overflow-wrap:anywhere}p,li{overflow-wrap:anywhere}p{margin:0 0 8px}
ul{margin:0 0 10px;padding-left:22px}.note{color:#555;font-size:14px}.said{color:#555}
form{display:inline-block;margin:4px 8px 0 0}form.wide{display:block;margin:0 0 10px}button{font:inherit;border:1px solid #1a1a1a;border-radius:6px;padding:8px 14px;background:#fff;color:#1a1a1a;cursor:pointer}
button.main{background:#1a1a1a;color:#fff}a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #0b57d0;outline-offset:2px}
label{display:block;margin:0 0 8px}label.tick{display:flex;gap:10px;align-items:flex-start}label.tick input{margin-top:6px}
input[type=text],select{font:inherit;padding:8px 10px;border:1px solid #767676;border-radius:6px;width:100%;max-width:360px;box-sizing:border-box;display:block;margin:4px 0 12px}
.notice{border-radius:6px;padding:10px 12px;margin:0 0 16px;background:#e7f4e8}.notice.error{background:#fdecea}fieldset{border:0;margin:0 0 16px;padding:0}legend{font-weight:600;margin:0 0 8px;padding:0}`;

const CLASSES: Readonly<Record<DataClass, string>> = {
  public: "what anyone can already see",
  business: "business information, such as times, prices, and what is free",
  personal: "personal information about people, and only about those who agreed to it",
};
const dataSentence = (classes: readonly DataClass[]) => classes.map((c) => CLASSES[c]).join("; ");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

const shell = (title: string, ctx: PageContext, body: Html): string =>
  html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${title}</title>
        <style ${ctx.nonce ? html`nonce="${ctx.nonce}"` : ""}>
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <main>
          <h1>${title}</h1>
          <p class="who">Signed in as ${ctx.who}. <a href="/_enid/edit">Your site</a> · <a href="/_enid/needs">What needs you</a></p>
          ${
            ctx.notice
              ? html`<p class="notice ${ctx.notice.kind}" role="status">
                  ${ctx.notice.text} ${ctx.notice.link ? html`<a href="${ctx.notice.link.href}">${ctx.notice.link.label}</a>` : ""}
                </p>`
              : ""
          }
          ${body}
        </main>
      </body>
    </html>`.value;

/** One button: a form of its own, with the page's token. */
const button = (ctx: PageContext, verb: string, label: string, fields: Record<string, string>, main = false) =>
  html`<form method="post" action="/_enid/connected-sites/${verb}">
    <input type="hidden" name="csrf" value="${ctx.csrf}" />
    ${Object.entries(fields).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}" />`)}
    <button ${main ? html`class="main"` : ""}>${label}</button>
  </form>`;

const said = (l: LinkView) =>
  l.calledItself ? html`<p class="said">It calls itself “${l.calledItself}”. That is its own word for itself.</p>` : "";
const theyMay = (l: LinkView, lead: string) =>
  l.theyMay.length
    ? html`<p>${lead}</p>
        <ul>
          ${l.theyMay.map((a) => html`<li>${a.description ?? `${a.id} (your site no longer offers this, so it does nothing)`}</li>`)}
        </ul>`
    : html`<p>It can use nothing on your site.</p>`;
const weMay = (l: LinkView, lead: string) =>
  l.weMay.length
    ? html`<p>${lead}</p>
        <ul>
          ${l.weMay.map((a) => html`<li>“${a.description}”</li>`)}
        </ul>
        <p class="note">Those are the words of ${l.site}.</p>`
    : "";
const terms = (l: LinkView) =>
  html`<p class="note">
    Kind of information: ${dataSentence(l.dataClasses)}. Until ${day(l.expiresAt)}. Neither site can change the other.
  </p>`;
const tellAgain = (l: LinkView, ctx: PageContext) =>
  l.notTold
    ? html`<p>${l.site} has not heard this yet.</p>
        ${button(ctx, "tell", "Tell them again", { site: l.site })}`
    : "";

function card(l: LinkView, ctx: PageContext): Html {
  const act = { site: l.site, request: l.request };
  if (l.state === "waiting" && l.askedBy === "peer")
    return html`<div class="card asks">
      <h3>${l.site} wants to connect with your site</h3>
      ${said(l)} ${theyMay(l, "If you approve, it can use this on your site:")} ${weMay(l, "And your site can use this there:")} ${terms(l)}
      <p class="note">Approve only if you know who runs ${l.site}. You can end it at any time.</p>
      ${button(ctx, "approve", "Approve", act, true)}${button(ctx, "end", "Decline", act)}
    </div>`;
  if (l.state === "waiting")
    return html`<div class="card">
      <h3>You asked ${l.site} to connect</h3>
      <p>
        It waits for its owner to approve, until
        ${day(new Date(Math.min(Date.parse(l.askedAt) + 14 * 86_400_000, Date.parse(l.expiresAt))).toISOString())}.
      </p>
      ${theyMay(l, "Once approved, it can use this on your site:")} ${weMay(l, "And your site can use this there:")} ${terms(l)}
      ${tellAgain(l, ctx)} ${button(ctx, "end", "Take it back", act)}
    </div>`;
  if (l.state === "connected")
    return html`<div class="card">
      <h3>${l.site}</h3>
      ${said(l)} ${theyMay(l, "It can use this on your site:")} ${weMay(l, "Your site can use this there:")} ${terms(l)}
      ${l.approvedBy?.startsWith("policy:") ? html`<p class="note">Approved by itself, because ${l.site} is another site of yours.</p>` : ""}
      ${tellAgain(l, ctx)} ${button(ctx, "end", "End this connection", act)}
    </div>`;
  const how =
    l.state === "expired"
      ? `The connection ended on ${day(l.expiresAt)}.`
      : l.state === "lapsed"
        ? l.askedBy === "peer"
          ? "Its request was not answered in time."
          : "Your request was not answered in time."
        : l.approvedAt
          ? `${l.endedBy === "peer" ? "It" : "You"} ended the connection${l.endedAt ? ` on ${day(l.endedAt)}` : ""}.`
          : l.askedBy === l.endedBy
            ? l.askedBy === "us"
              ? "You took your request back."
              : "It took its request back."
            : l.askedBy === "us"
              ? "It declined your request."
              : "You declined its request.";
  return html`<div class="card">
    <h3>${l.site}</h3>
    <p>${how} It can use nothing on your site.</p>
    ${tellAgain(l, ctx)}
  </div>`;
}

export function renderConnectedSites(list: { connections: LinkView[]; offers: LinkedAction[] }, ctx: PageContext): string {
  const { connections: all } = list;
  const asks = all.filter((l) => l.state === "waiting" && l.askedBy === "peer");
  const live = all.filter((l) => l.state === "connected");
  const asked = all.filter((l) => l.state === "waiting" && l.askedBy === "us");
  const over = all.filter((l) => !asks.includes(l) && !live.includes(l) && !asked.includes(l)).slice(0, 20);
  const section = (title: string, links: LinkView[]) =>
    links.length
      ? html`<h2>${title}</h2>
          ${links.map((l) => card(l, ctx))}`
      : "";
  return shell(
    "Connected sites",
    ctx,
    html`${section("Waiting for you", asks)}
      <h2>Connected</h2>
      ${live.length ? live.map((l) => card(l, ctx)) : html`<p>Your site is not connected with any other site.</p>`}
      ${section("Waiting for them", asked)}
      <h2>Connect with another site</h2>
      <form class="wide" method="post" action="/_enid/connected-sites/look">
        <input type="hidden" name="csrf" value="${ctx.csrf}" />
        <label>Its address <input type="text" name="site" required maxlength="140" placeholder="table.example" autocomplete="off" /></label>
        <button class="main">See what it offers</button>
      </form>
      <p class="note">Nothing is shared by looking. Its owner has to approve before anything works.</p>
      <h2>What your site offers to connected sites</h2>
      ${
        list.offers.length
          ? html`<ul>
                ${list.offers.map((a) => html`<li>${a.description} <span class="note">(${dataSentence(a.dataClasses)})</span></li>`)}
              </ul>
              <p class="note">Any Enid site can see this list. Only the ones you connect with can use it.</p>`
          : html`<p>Nothing yet. An action is offered when its code says expose: "linked".</p>`
      }
      ${section("Over", over)}`,
  );
}

/** What another site offers, to choose from, before asking it. */
export function renderOffer(
  seen: { site: string; calledItself: string | null; theyOffer: LinkedAction[]; weOffer: LinkedAction[] },
  ctx: PageContext,
): string {
  const ticks = (name: string, actions: LinkedAction[], quote: boolean) =>
    actions.map(
      (a) =>
        html`<label class="tick"
          ><input type="checkbox" name="${name}" value="${a.id}" /><span
            >${quote ? `“${a.description}”` : a.description} <span class="note">(${dataSentence(a.dataClasses)})</span></span
          ></label
        >`,
    );
  const nothing = seen.theyOffer.length + seen.weOffer.length === 0;
  return shell(
    `Connect with ${seen.site}`,
    ctx,
    html`${seen.calledItself ? html`<p class="said">It calls itself “${seen.calledItself}”. That is its own word for itself.</p>` : ""}
      ${
        nothing
          ? html`<p>Neither site offers anything to connected sites yet, so there is nothing to connect.</p>`
          : html`<form class="wide" method="post" action="/_enid/connected-sites/ask">
                <input type="hidden" name="csrf" value="${ctx.csrf}" /><input type="hidden" name="site" value="${seen.site}" />
                <fieldset>
                  <legend>What your site wants to use there</legend>
                  ${seen.theyOffer.length ? ticks("use", seen.theyOffer, true) : html`<p>It offers nothing yet.</p>`}
                </fieldset>
                <fieldset>
                  <legend>What it may use on your site</legend>
                  ${seen.weOffer.length ? ticks("offer", seen.weOffer, false) : html`<p>Your site offers nothing yet.</p>`}
                </fieldset>
                <label
                  >For how long
                  <select name="days">
                    <option value="30">30 days</option>
                    <option value="90">3 months</option>
                    <option value="365" selected>1 year</option>
                  </select></label
                >
                <button class="main">Ask ${seen.site} to connect</button>
              </form>
              <p class="note">
                You agree to this by asking. It starts when the owner of ${seen.site} approves, and either of you can end it at any time.
              </p>`
      }
      <p><a href="/_enid/connected-sites">Back to connected sites</a></p>`,
  );
}
