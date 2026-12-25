/**
 * "Needs you" (R2-3): one list of what waits for the owner, in words for someone who has never seen
 * the code. Each item says what happened, what it means, and what to press. The page, the API, the
 * daily digest, and the emails all show this one list.
 *
 * - The sentences are Enid's own. The only words from elsewhere are a change's intent (contacts
 *   removed, one line, cut short), and none at all when a tainted run or an outsider wrote it: this
 *   goes out by email, where a link in it could be pressed.
 * - It says what to do and decides nothing: every link leads to a page that asks decide() again.
 */
import { withoutContacts, type UrgentNotice } from "./digest";

export type NeedsKind =
  | "site_broken"
  | "repair_needed"
  | "no_delivery"
  | "delivery_failed"
  | "backend_unsure"
  | "backend_waiting"
  | "site_asks"
  | "change_waiting"
  | "change_not_live"
  | "agent_failed"
  | "change_undone";

/** The most pressing first: what visitors see now, then what keeps the owner from hearing, then decisions, then news. */
export const NEEDS_ORDER: readonly NeedsKind[] = [
  "site_broken",
  "repair_needed",
  "no_delivery",
  "delivery_failed",
  "backend_unsure",
  "backend_waiting",
  "site_asks",
  "change_waiting",
  "change_not_live",
  "agent_failed",
  "change_undone",
];

export interface NeedsItem {
  kind: NeedsKind;
  /** The same for the same thing each time the list is made. */
  key: string;
  /** What it is, in one line. */
  title: string;
  /** What it means, and what happens if nothing is done. */
  detail: string;
  /** The button: what it says, and a path on this site. Null when there is nothing on this site to press. */
  press: { label: string; link: string } | null;
  at: string;
}

export interface NeedsList {
  items: NeedsItem[];
  /** How many there are beyond the ones listed. */
  more: number;
  /** Parts of the list that could not be read just now, in words. The rest is complete. */
  unread: string[];
}

/** The page that shows the list. */
export const NEEDS_PATH = "/_enid/needs";

const AGENT_NAMES: Readonly<Record<string, string>> = {
  "enid.site-manager": "The Site Manager",
  "enid.seo-manager": "The SEO Manager",
  "enid.api-maintenance": "The API Maintenance agent",
};
const plainId = (id: string) => id.replace(/[^A-Za-z0-9._:/#-]/g, "").slice(0, 80);
/** An agent, as an owner knows it. */
export const agentName = (id: string): string => AGENT_NAMES[id] ?? `Your agent ${plainId(id)}`;
/** Who asked for a change, as an owner knows them. */
export const askerName = (actor: { type: string; id: string }): string =>
  actor.type === "agent"
    ? agentName(actor.id)
    : actor.type === "user" || actor.type === "person"
      ? "Someone on your team"
      : "A connected assistant";

/** A check's target ("route:/pricing", "form:form:quote", "action:site.lookup"), in words. */
export function targetName(target: string): string {
  const [kind = "", ...rest] = target.split(":");
  const id = plainId(rest.join(":"));
  if (kind === "route") return id === "/" ? "your home page" : `the page ${id}`;
  if (kind === "render" || kind === "page") return "one of your pages";
  if (kind === "form") return "one of your forms";
  if (kind === "calculator") return "one of your calculators";
  if (kind === "redirect") return "one of your old links";
  if (kind === "action" || kind === "contract") return `a feature of your site (${id})`;
  return "part of your site";
}

/** A change's own words, for a title: one line, no contacts, cut short; null when they came from outside. */
export function intentLine(intent: string, tainted: boolean): string | null {
  if (tainted) return null;
  const line = withoutContacts(intent).replace(/\s+/g, " ").trim();
  const chars = [...line];
  return line ? (chars.length > 120 ? `${chars.slice(0, 119).join("")}…` : line) : null;
}

/** "3 things need you", as a subject or a heading. */
export const needsHeading = (n: number): string => (n === 0 ? "Nothing needs you" : n === 1 ? "1 thing needs you" : `${n} things need you`);

/** The list as plain text. `base` is the site's address, so that an email's links can be opened. */
export function needsText(list: NeedsList, base = ""): string {
  const total = list.items.length + list.more;
  const lines = [`${needsHeading(total)}${total ? ":" : "."}`];
  list.items.forEach((i, n) => {
    lines.push("", `${n + 1}. ${i.title}`, `   ${i.detail}`);
    if (i.press) lines.push(`   ${i.press.label}: ${base}${i.press.link}`);
  });
  if (list.more) lines.push("", `And ${list.more} more. See them all: ${base}${NEEDS_PATH}`);
  for (const u of list.unread) lines.push("", u);
  return lines.join("\n");
}

/** An urgent notice as an email to the owner, or null for one that asks nothing of them. */
export function urgentEmail(n: UrgentNotice, base: string): { subject: string; text: string } | null {
  const at = (path: string) => `${base}${path}`;
  const change = n.changeSetId ? `/_enid/approvals/${encodeURIComponent(n.changeSetId)}` : NEEDS_PATH;
  const all = `\n\nEverything that needs you: ${at(NEEDS_PATH)}`;
  if (n.kind === "rollback")
    return {
      subject: "A change to your site was undone",
      text: `A change broke something on your site, so it was undone. Your site is back as it was before. You do not have to do anything.\n\nSee the change: ${at(change)}${all}`,
    };
  if (n.kind === "watch_breach")
    return {
      subject: "Something on your site is broken",
      text: `Something on your site stopped working after a change, and the change is still live. Look at your site now. If it is broken, go back to the version before.\n\nSee your versions and go back: ${at(VERSIONS_PATH)}\nSee the change: ${at(change)}${all}`,
    };
  if (n.kind === "security_waiting")
    return {
      subject: "A security change is waiting for you",
      text: `Someone asked for a change to who, or what, may act on your site. Nothing happens until you decide. If you did not expect it, reject it.\n\nLook at it and decide: ${at(change)}${all}`,
    };
  if (n.kind === "budget_stopped")
    return {
      subject: "An agent has used up its budget",
      text: `An agent on your site has used up its budget for AI, so it has paused. Your site keeps working. Most agents try again by themselves when the budget opens again. To let it do more, ask whoever set up your site to raise the budget.${all}`,
    };
  return null;
}

/** Where a person sees the published versions and goes back to one. */
export const VERSIONS_PATH = "/_enid/edit/publish";
