/**
 * The owner's page for connections with other sites (M4-9) at /_enid/connected-sites, server-rendered:
 * who asks, what they could use here, what this site could use there, and one button to approve or
 * end it. No script; every value goes through html``, so text is text (AGENTS.md rule 12).
 *
 * What this site does is said in this site's words. The other site is named by the domain it proved;
 * its name for itself and what it says of its actions are quoted, and said to be its words (T-23).
 */
import { formatOfAction, passOnText, sharedActionId, type DataClass, type LinkedAction } from "@enidjs/core";
import type { LinkView, PassingForm, SharingSwitch, SharingView } from "@enidjs/server";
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

const STYLE = `*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:26px;line-height:1.25;margin:0 0 12px;overflow-wrap:anywhere}
h2{font-size:19px;line-height:1.3;margin:28px 0 12px}h3{font-size:16px;margin:0 0 8px;overflow-wrap:anywhere}p,li{overflow-wrap:anywhere}p{margin:0 0 12px}a{color:#0b57d0}
.who{color:#555;margin:0 0 20px;font-size:14px}.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:0 0 12px}.card>:last-child{margin-bottom:0}
.card.asks{border-left:4px solid #0b57d0}.warn{background:#fff4e5;border-left:4px solid #e65100;padding:12px 16px}
ul{margin:0 0 12px;padding-left:22px}.note{color:#555;font-size:14px}.said{color:#555}
form{display:inline-block;margin:0 8px 8px 0}form.wide{display:block;margin:0 0 12px}
button{font:inherit;min-height:44px;padding:8px 18px;border:1px solid #767676;border-radius:8px;background:#fff;color:#1a1a1a;cursor:pointer;overflow-wrap:anywhere}
button.main{background:#0b57d0;border-color:#0b57d0;color:#fff;font-weight:600}button.end{border-color:#b3261e;color:#b3261e}:focus-visible{outline:3px solid #f9a825;outline-offset:2px}
label{display:block;margin:0 0 8px}label.tick{display:flex;gap:10px;align-items:flex-start;min-height:44px;margin:0;padding:9px 0;cursor:pointer}label.tick input{flex:none;width:20px;height:20px;margin:2px 0 0}
input[type=text],select{font:inherit;color:inherit;min-height:44px;padding:8px 12px;border:1px solid #767676;border-radius:8px;background:#fff;width:100%;max-width:360px;display:block;margin:4px 0 12px}
.notice{border:1px solid #2e7d32;border-left-width:4px;border-radius:10px;padding:12px 16px;margin:0 0 16px;background:#e7f4e8}.notice.error{border-color:#b3261e;background:#fdecea}
.row{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:baseline;justify-content:space-between}.row h3{margin:0 0 4px}.state{font-size:14px;font-weight:600;padding:2px 10px;border-radius:999px;border:1px solid #767676;white-space:nowrap}.state.on{background:#e7f4e8;border-color:#2e7d32}
.pass{border-top:1px solid #ddd;margin:16px 0 12px;padding:14px 0 0}
fieldset{border:0;margin:0 0 16px;padding:0;min-width:0}legend{font-weight:600;margin:0 0 4px;padding:0}summary{min-height:44px;padding:10px 0;cursor:pointer}`;

const CLASSES: Readonly<Record<DataClass, string>> = {
  public: "what anyone can already see",
  business: "business information, such as times, prices, and what is free",
  personal: "personal information about people, and only about those who agreed to it",
};
const dataSentence = (classes: readonly DataClass[]) => classes.map((c) => CLASSES[c]).join("; ");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

const TIMES = sharedActionId("network/availability@1");
const CUSTOMERS = sharedActionId("network/lead@1");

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
          <p class="who">Signed in as ${ctx.who}. <a href="/_enid/edit">Edit your site</a> · <a href="/_enid/needs">What needs you</a></p>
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
const button = (ctx: PageContext, verb: string, label: string, fields: Record<string, string>, look?: "main" | "end") =>
  html`<form method="post" action="/_enid/connected-sites/${verb}">
    <input type="hidden" name="csrf" value="${ctx.csrf}" />
    ${Object.entries(fields).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}" />`)}
    <button ${look ? html`class="${look}"` : ""}>${label}</button>
  </form>`;

const said = (l: LinkView) =>
  l.calledItself ? html`<p class="said">It calls itself “${l.calledItself}”. That is its own word for itself.</p>` : "";
const theyMay = (l: LinkView, lead: string) =>
  l.theyMay.length
    ? html`<p>${lead}</p>
        <ul>
          ${l.theyMay.map(
            (a) =>
              html`<li>
                ${a.description ?? `Something your site no longer offers, so it does nothing (${a.id})`}
                ${a.off ? html`<strong>You turned this off, so it cannot use it now.</strong>` : ""}
              </li>`,
          )}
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
  html`<p>Kind of information: ${dataSentence(l.dataClasses)}. Until ${day(l.expiresAt)}. Neither site can change the other.</p>`;
const tellAgain = (l: LinkView, ctx: PageContext) =>
  l.notTold
    ? html`<p>${l.site} has not heard this yet.</p>
        ${button(ctx, "tell", "Tell them again", { site: l.site })}`
    : "";

const state = (on: boolean) => html`<span class="state ${on ? "on" : ""}">${on ? "On" : "Off"}</span>`;
/** The switch for each of the owner's forms: whether it offers to send its visitor to that site too. */
const passing = (l: LinkView, forms: readonly PassingForm[], ctx: PageContext) =>
  l.weMay.some((a) => formatOfAction(a.id) === "network/lead@1") || forms.some((f) => f.sites.some((s) => s.site === l.site))
    ? forms.map((f) => {
        const has = f.sites.find((s) => s.site === l.site);
        const on = has !== undefined;
        return html`<div class="pass">
          <div class="row">
            <h3>Offer ${l.site} to people who use “${f.title}”</h3>
            ${state(on)}
          </div>
          <p>
            ${on ? "Your form has a box" : "Adds a box to your form"} that says “${has?.text ?? passOnText(l.site)}” Nothing is sent unless
            the visitor ticks it.
          </p>
          ${button(ctx, "pass", on ? "Turn off" : "Turn on", { site: l.site, form: f.form, on: on ? "0" : "1" })}
        </div>`;
      })
    : "";

/** `first`: the request at the top, whose button is the page's main one. */
function card(l: LinkView, ctx: PageContext, first = false, forms: readonly PassingForm[] = []): Html {
  const act = { site: l.site, request: l.request };
  if (l.state === "waiting" && l.askedBy === "peer")
    return html`<div class="card asks">
      <h3>${l.site} wants to connect with your site</h3>
      ${said(l)} ${theyMay(l, "If you approve, it can use this on your site:")} ${weMay(l, "And your site can use this there:")} ${terms(l)}
      <p class="warn"><strong>Approve only if you know who runs ${l.site}.</strong> You can end it at any time.</p>
      ${button(ctx, "approve", "Approve and connect", act, first ? "main" : undefined)}${button(ctx, "end", "Decline", act)}
    </div>`;
  if (l.state === "waiting")
    return html`<div class="card">
      <h3>You asked ${l.site} to connect</h3>
      <p>
        It waits for its owner to approve, until
        ${day(new Date(Math.min(Date.parse(l.askedAt) + 14 * 86_400_000, Date.parse(l.expiresAt))).toISOString())}.
      </p>
      ${theyMay(l, "Once approved, it can use this on your site:")} ${weMay(l, "And your site can use this there:")} ${terms(l)}
      ${tellAgain(l, ctx)} ${button(ctx, "end", "Take back your request", act)}
    </div>`;
  if (l.state === "connected")
    return html`<div class="card">
      <h3>${l.site}</h3>
      ${said(l)} ${theyMay(l, "It can use this on your site:")} ${weMay(l, "Your site can use this there:")} ${terms(l)}
      ${l.approvedBy?.startsWith("policy:") ? html`<p class="note">Approved by itself, because ${l.site} is another site of yours.</p>` : ""}
      ${passing(l, forms, ctx)} ${tellAgain(l, ctx)} ${button(ctx, "end", "End this connection", act, "end")}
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

/** One switch over what every connected site may do. */
function sharingCard(what: "times" | "customers", s: SharingSwitch | null, ctx: PageContext): Html | "" {
  if (!s) return "";
  const said =
    what === "times"
      ? {
          title: "Tell connected sites which times are free",
          does: "They see times only, never who booked the others.",
        }
      : {
          title: "Take customers from connected sites",
          does: "Each arrives with the people who use your own form, and only if they agreed to it.",
        };
  const label = s.choices.find((c) => c.collection === s.collection)?.label;
  return html`<div class="card">
    <div class="row">
      <h3>${said.title}</h3>
      ${state(s.on)}
    </div>
    <p>${said.does}${label ? ` It is on for “${label}”.` : ""}</p>
    ${
      s.on && s.collection !== null
        ? button(ctx, "share", "Turn off", { what, collection: s.collection, on: "0" })
        : s.choices.length
          ? s.choices.map((c) =>
              button(ctx, "share", s.choices.length > 1 ? `Turn on for “${c.label}”` : "Turn on", {
                what,
                collection: c.collection,
                on: "1",
              }),
            )
          : html`<p class="note">Your site cannot do this yet. ${s.why ?? "None of your forms keeps what it needs."}</p>`
    }
  </div>`;
}

export function renderConnectedSites(
  list: { connections: LinkView[]; offers: LinkedAction[]; switches: SharingView | null },
  ctx: PageContext,
): string {
  const { connections: all } = list;
  // What has a switch is said there.
  const { times, customers } = list.switches ?? { times: null, customers: null };
  const offers = list.offers.filter((a) => !(times && a.id === TIMES) && !(customers && a.id === CUSTOMERS));
  const asks = all.filter((l) => l.state === "waiting" && l.askedBy === "peer");
  const live = all.filter((l) => l.state === "connected");
  const asked = all.filter((l) => l.state === "waiting" && l.askedBy === "us");
  const over = all.filter((l) => !asks.includes(l) && !live.includes(l) && !asked.includes(l)).slice(0, 20);
  const section = (title: string, links: LinkView[]) =>
    links.length
      ? html`<h2>${title}</h2>
          ${links.map((l, i) => card(l, ctx, i === 0))}`
      : "";
  return shell(
    "Connected sites",
    ctx,
    html`<p>Another website can use a few chosen features of yours, and yours can use some of theirs. Both owners have to agree first.</p>
      ${section("Waiting for you", asks)}
      <h2>Connected</h2>
      ${
        live.length
          ? live.map((l) => card(l, ctx, false, list.switches?.forms))
          : html`<p>Your site is not connected with any other site. To start, type the address of one below.</p>`
      }
      ${section("Waiting for them", asked)}
      <h2>Connect with another site</h2>
      <form class="wide" method="post" action="/_enid/connected-sites/look">
        <input type="hidden" name="csrf" value="${ctx.csrf}" />
        <label
          >The other site's address <input type="text" name="site" required maxlength="140" placeholder="table.example" autocomplete="off"
        /></label>
        <button ${asks.length ? "" : html`class="main"`}>See what it offers</button>
      </form>
      <p class="note">Nothing is shared by looking. Its owner has to approve before anything works.</p>
      <h2>What your site offers to connected sites</h2>
      ${
        list.switches
          ? html`${sharingCard("times", times, ctx)} ${sharingCard("customers", customers, ctx)}
              <p class="note">
                Turning something on gives nothing by itself: a site can use it once you both agree to connect with it included. If you are
                connected already and it is not in the list above, connect again.
              </p>`
          : ""
      }
      ${
        offers.length
          ? html`<ul>
                ${offers.map((a) => html`<li>${a.description} <span class="note">(${dataSentence(a.dataClasses)})</span></li>`)}
              </ul>
              <p class="note">Any Enid site can see this list. Only the ones you connect with can use it.</p>`
          : list.switches
            ? ""
            : html`<p>Nothing yet. Whoever builds your site can add something to offer.</p>
                <details>
                  <summary>Technical details</summary>
                  <p>An action is offered when its code says expose: "linked".</p>
                </details>`
      }
      ${section("No longer connected", over)}`,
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
          ? html`<p>
              Neither site offers anything to connected sites yet, so there is nothing to connect. You can turn something on under “What
              your site offers”.
            </p>`
          : html`<form class="wide" method="post" action="/_enid/connected-sites/ask">
                <input type="hidden" name="csrf" value="${ctx.csrf}" /><input type="hidden" name="site" value="${seen.site}" />
                <fieldset>
                  <legend>What your site wants to use there</legend>
                  ${seen.theyOffer.length ? ticks("use", seen.theyOffer, true) : html`<p>It offers nothing yet.</p>`}
                </fieldset>
                <fieldset>
                  <legend>What it may use on your site</legend>
                  ${seen.weOffer.length ? ticks("offer", seen.weOffer, false) : html`<p>Your site offers nothing yet. You can turn something on under “What your site offers”, then come back.</p>`}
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
