/**
 * The "Needs you" page (R2-3) at /_enid/needs, server-rendered: the owner's one list. It has no form
 * and no button that changes anything: each link leads to the page that does, which asks decide()
 * again. Every value goes through html``, so text is text (AGENTS.md rule 12), with the approvals
 * page's headers (no script, no framing, no caching).
 *
 * And the emails that carry the same list, sent by the app's mailer when it has no enid.digest or
 * enid.urgent handler of its own.
 */
import {
  DIGEST_JOB,
  needsHeading,
  needsText,
  URGENT_JOB,
  urgentEmail,
  type Digest,
  type NeedsItem,
  type NeedsList,
  type UrgentNotice,
} from "@enidjs/core";
import type { DeliveryHandler, NeedsDelivery } from "@enidjs/server";
import { html, Html } from "./html";

const STYLE = `*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:26px;line-height:1.25;margin:0 0 4px;overflow-wrap:anywhere}
.who{color:#555;margin:0 0 20px;font-size:14px}p{margin:0 0 12px;overflow-wrap:anywhere}a{color:#0b57d0}
ol{list-style:none;margin:0;padding:0}li{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px;margin:0 0 12px}li>:last-child{margin-bottom:0}
li.now{border-left:4px solid #b3261e}.problem{color:#b3261e;font-weight:600;font-size:14px;margin:0 0 4px}h2{font-size:19px;line-height:1.3;margin:0 0 4px;overflow-wrap:anywhere}
.when{color:#555;font-size:14px;margin:0 0 8px}
a.press{display:inline-flex;align-items:center;min-height:44px;padding:8px 18px;border:1px solid #767676;border-radius:8px;background:#fff;color:#1a1a1a;text-decoration:none}
a.press.main{background:#0b57d0;border-color:#0b57d0;color:#fff;font-weight:600}:focus-visible{outline:3px solid #f9a825;outline-offset:2px}
summary{min-height:44px;padding:10px 0;color:#0b57d0;cursor:pointer}.unread{background:#fff4e5;border-left:4px solid #e65100;padding:12px 16px}`;

/** How many show at once; the rest open under one line. A problem is never behind it, however many there are. */
const FIRST = 5;
const NOW: ReadonlySet<string> = new Set(["site_broken", "repair_needed", "no_delivery", "delivery_failed", "backend_unsure"]);

/** "25 December, 13:00 UTC", with the exact time for a machine. */
const when = (iso: string): Html => {
  const at = new Date(iso);
  const day = at.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
  return html`<time datetime="${iso}">${day}, ${at.toISOString().slice(11, 16)} UTC</time>`;
};

export function renderNeeds(list: NeedsList, who: string, nonce: string | undefined): string {
  const total = list.items.length + list.more;
  // One button stands out: the first that asks for something.
  const main = list.items.find((i) => i.press && i.kind !== "change_undone");
  const row = (i: NeedsItem, n: number): Html => {
    const now = NOW.has(i.kind);
    return html`<li ${now ? html`class="now"` : ""}>
      ${now ? html`<p class="problem">Problem</p>` : ""}
      <h2 id="need-${n}">${i.title}</h2>
      ${i.kind === "no_delivery" ? "" : html`<p class="when">${when(i.at)}</p>`}
      <p>${i.detail}</p>
      ${
        i.press
          ? html`<a class="press${i === main ? " main" : ""}" href="${i.press.link}" aria-describedby="need-${n}">${i.press.label}</a>`
          : ""
      }
    </li>`;
  };
  const first = Math.max(FIRST, list.items.map((i) => NOW.has(i.kind)).lastIndexOf(true) + 1);
  const rest = list.items.slice(first);
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${needsHeading(total)}</title>
        <style ${nonce ? html`nonce="${nonce}"` : ""}>
          ${new Html(STYLE)}
        </style>
      </head>
      <body>
        <main>
          <h1>${needsHeading(total)}</h1>
          <p class="who">
            Signed in as ${who}. <a href="/_enid/edit">Edit your site</a> · <a href="/_enid/approvals">All changes to approve</a>
          </p>
          ${list.unread.map((u) => html`<p class="unread">${u}</p>`)}
          ${
            total
              ? html`<p>The most pressing is first. Opening one changes nothing: you decide on the next page.</p>`
              : list.unread.length
                ? ""
                : html`<p>
                    You are all caught up. When a change waits for your yes, or something on your site stops working, you see it here.
                  </p>`
          }
          <ol>
            ${list.items.slice(0, first).map(row)}
          </ol>
          ${
            rest.length
              ? html`<details>
                  <summary>Show ${rest.length} more</summary>
                  <ol>
                    ${rest.map((i, n) => row(i, n + first))}
                  </ol>
                </details>`
              : ""
          }
          ${list.more ? html`<p>There are at least ${list.more} more. They show here as you settle these.</p>` : ""}
        </main>
      </body>
    </html>`.value;
}

/** An address a message may go to: one address, no spaces, no line break, no list. */
const ADDRESS = /^[^\s@<>()[\],;:"\\]{1,64}@[^\s@<>()[\],;:"\\]{1,190}\.[^\s@<>()[\],;:"\\.]{2,63}$/;

/** The addresses to tell (ENID_NOTIFY_EMAIL: one, or several with commas), or what is wrong with them. */
export function notifyAddresses(given: string | readonly string[] | undefined): string[] {
  const all = (typeof given === "string" ? given.split(",") : [...(given ?? [])]).map((a) => a.trim()).filter(Boolean);
  // Never echoed: an address is personal, and this ends up in a log.
  if (all.some((a) => !ADDRESS.test(a)))
    throw new Error("ENID_NOTIFY_EMAIL (or createEnidApp notifyEmail) is not an email address. Use one address, or several with commas.");
  if (all.length > 10)
    throw new Error("ENID_NOTIFY_EMAIL (or createEnidApp notifyEmail) names more than 10 addresses. Use a mailing list.");
  return [...new Set(all)];
}

export interface OwnerMail {
  mailer: { send(message: { to: string; subject: string; text: string }): Promise<void> } | undefined;
  to: readonly string[];
  /** The site's address, for the links and the subject. */
  base: string;
  now?: () => Date;
}

/** Urgent news older than this is not mailed: a site that just set up email is not sent its history. It is in the list. */
const STALE_MS = 2 * 86_400_000;

/** The email handlers for the framework's two jobs, for those the app does not handle itself; none without a mailer and an address. */
export function ownerMail(mail: OwnerMail, own: readonly string[]): { handlers: Record<string, DeliveryHandler>; delivery: NeedsDelivery } {
  const { mailer } = mail;
  const lacks: ("mailer" | "address")[] = [...(mailer ? [] : ["mailer" as const]), ...(mail.to.length ? [] : ["address" as const])];
  const handlers: Record<string, DeliveryHandler> = {};
  if (mailer && !lacks.length) {
    const site = new URL(mail.base).hostname;
    // One message to all of them would show each the others' addresses; a retry may repeat one that arrived.
    const send = async (subject: string, text: string, signal: AbortSignal) => {
      for (const to of mail.to) {
        signal.throwIfAborted();
        await mailer.send({ to, subject: `${site}: ${subject}`, text });
      }
    };
    const digest: DeliveryHandler = async ({ job, signal }) => {
      const { needs } = JSON.parse(job.payload.json ?? "{}") as Partial<Digest>;
      // A quiet day sends nothing.
      if (!needs || !(needs.items.length + needs.unread.length)) return;
      await send(needsHeading(needs.items.length + needs.more), needsText(needs, mail.base), signal);
    };
    const urgent: DeliveryHandler = async ({ job, signal }) => {
      const notice = JSON.parse(job.payload.json ?? "{}") as UrgentNotice;
      if (!(Date.parse(notice.at) > (mail.now ?? (() => new Date()))().getTime() - STALE_MS)) return;
      const m = urgentEmail(notice, mail.base);
      if (m) await send(m.subject, m.text, signal);
    };
    // The app's own handler for a job takes the place of its email.
    if (!own.includes(DIGEST_JOB)) handlers[DIGEST_JOB] = digest;
    if (!own.includes(URGENT_JOB)) handlers[URGENT_JOB] = urgent;
  }
  const has = (kind: string) => own.includes(kind) || Object.hasOwn(handlers, kind);
  return { handlers, delivery: { digest: has(DIGEST_JOB), urgent: has(URGENT_JOB), lacks } };
}
