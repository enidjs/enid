/**
 * The "Needs you" page (R2-3) at /_enid/needs, server-rendered: the owner's one list. It has no form
 * and no button that changes anything: each link leads to the page that does, which asks decide()
 * again. Every value goes through html``, so text is text (AGENTS.md rule 12), with the approvals
 * page's headers (no script, no framing, no caching).
 *
 * And the emails that carry the same list, sent by the app's mailer when it has no enid.digest or
 * enid.urgent handler of its own.
 */
import { DIGEST_JOB, needsHeading, needsText, URGENT_JOB, urgentEmail, type Digest, type NeedsList, type UrgentNotice } from "@enidjs/core";
import type { DeliveryHandler, NeedsDelivery } from "@enidjs/server";
import { html, Html } from "./html";

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
main{max-width:720px;margin:0 auto;padding:24px 16px}h1{font-size:26px;margin:0 0 4px}.who{color:#555;margin:0 0 20px;font-size:14px}
ol{list-style:none;margin:0;padding:0}li{background:#fff;border:1px solid #ddd;border-left:4px solid #888;border-radius:8px;padding:14px 16px;margin:0 0 12px}
li.now{border-left-color:#b00020}li.news{border-left-color:#ddd}h2{font-size:17px;margin:0 0 4px;overflow-wrap:anywhere}p{margin:0 0 8px;overflow-wrap:anywhere}
a.press{display:inline-block;background:#1a1a1a;color:#fff;text-decoration:none;border-radius:6px;padding:8px 14px;margin:4px 0}
a.press:focus-visible{outline:3px solid #0b57d0;outline-offset:2px}.unread{background:#fff4e5;border-radius:6px;padding:10px 12px}`;

const NOW: ReadonlySet<string> = new Set(["site_broken", "repair_needed", "no_delivery", "delivery_failed", "backend_unsure"]);

export function renderNeeds(list: NeedsList, who: string, nonce: string | undefined): string {
  const total = list.items.length + list.more;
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
          <p class="who">Signed in as ${who}. <a href="/_enid/edit">Your site</a> · <a href="/_enid/approvals">All approvals</a></p>
          ${list.unread.map((u) => html`<p class="unread">${u}</p>`)}
          ${total || list.unread.length ? "" : html`<p>Your site is looked after. Come back when you like.</p>`}
          <ol>
            ${list.items.map(
              (i) =>
                html`<li class="${NOW.has(i.kind) ? "now" : i.kind === "change_undone" ? "news" : ""}">
                  <h2>${i.title}</h2>
                  <p>${i.detail}</p>
                  ${i.press ? html`<a class="press" href="${i.press.link}">${i.press.label}</a>` : ""}
                </li>`,
            )}
          </ol>
          ${list.more ? html`<p>There are ${list.more} more or so. They show here as you settle these.</p>` : ""}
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
