/**
 * The daily digest and urgent notices (BUILD_PLAN M4-5; design E7, E8): types, text, and payloads.
 *
 * - The digest is built once a day at 08:00 in the site's time zone, from the change sets waiting
 *   for a person and the urgent notices since the last digest. It is stored (one per day) and
 *   delivered as an outbox job of kind "enid.digest", which the app handles: email, chat, or the
 *   built-in webhook(). With no handler it is only stored.
 * - Three things are urgent and go out at once as "enid.urgent" jobs: an automatic rollback, a
 *   security-class change waiting for a person, and a run stopped by its budget. The watch (M4-6)
 *   also tells the owner at once of a breach after a person's publish, which it never rolls back,
 *   and of a watch a later publish stopped before its 15 minutes.
 * - A payload holds ids, intents, summaries, and links, never a record's contents. An intent is
 *   free text an author wrote, so anything shaped like an email address or a phone number is
 *   removed from it, and an intent from a tainted run is marked as such.
 */
import type { Id } from "./contracts";
import { utf8Length } from "./graph";
import { needsText, type NeedsList } from "./needs";

export const DIGEST_JOB = "enid.digest";
export const URGENT_JOB = "enid.urgent";

/** What is urgent (E8). */
export type UrgentKind = "rollback" | "security_waiting" | "budget_stopped" | "watch_breach" | "watch_stopped";

export interface UrgentNotice {
  kind: UrgentKind;
  at: string;
  /** What it is about, in one line, built from ids: no free text. */
  summary: string;
  /** The change's intent, when there is one: free text an author wrote, so contacts are removed and a tainted one is marked. */
  intent?: string;
  /** The intent came from a tainted run, or from outside (an external agent, a linked app). */
  tainted?: boolean;
  changeSetId?: Id;
  runId?: Id;
  agent?: Id;
  watchId?: Id;
  /** A path on this site that shows it. */
  link?: string;
}

export interface DigestItem {
  id: Id;
  intent: string;
  /** Proposed by a tainted run: its intent is the run's words, not a person's. */
  tainted: boolean;
  actor: string;
  changes: string[];
  warnings: number;
  link: string;
}

/** A change of an agent's autonomy level in one change class (M4-6 fills these). */
export interface LevelChange {
  agent: Id;
  changeClass: string;
  from: string;
  to: string;
  why: string;
  at: string;
}

/**
 * A backend write that waits for a person, or whose outcome is unknown (BUILD_PLAN B1-5b). Only
 * what it is and who asked: the sentence of a write that sends personal data is sealed, so the
 * digest leaves it out and points to the approvals page.
 */
export interface BackendDigestItem {
  id: Id;
  /** "billing.sendReminder". */
  operation: string;
  kind: "write" | "delete";
  /** "pending": waits for a person. "uncertain": it may or may not have reached the backend, and is not repeated. */
  status: "pending" | "uncertain";
  /** The operation's sentence, contacts removed, a tainted one marked; null when it sends personal data. */
  says: string | null;
  tainted: boolean;
  actor: string;
  /** When it was asked for, or when it ended uncertain. */
  at: string;
  link: string;
}

export interface Digest {
  /** The site's day, YYYY-MM-DD, in its time zone. */
  day: string;
  timeZone: string;
  generatedAt: string;
  open: DigestItem[];
  /** Open change sets beyond the ones listed. */
  openMore: number;
  urgent: UrgentNotice[];
  /** Urgent notices since the last digest beyond the ones listed (the payload's size cap). */
  urgentMore: number;
  levels: LevelChange[];
  /** Backend writes waiting for a person, then those that ended uncertain since the last digest (B1-5b). Absent in older digests. */
  backend?: BackendDigestItem[];
  /** Backend writes beyond the ones listed. */
  backendMore?: number;
  /** What needs the owner, in plain words (R2-3), at most 20 items. Absent in older digests. */
  needs?: NeedsList;
}

// From the start of a word only, so that a long text is read once. The same addresses are found.
const EMAIL = /(?<![^\s@<>()[\]])[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[^\s@<>()[\]]{2,}/g;
// A run of digits, spaces, and phone punctuation, standing alone (not inside an id). A longer run is
// removed in pieces (one with 200 digits and no space is no phone number), so that the time taken stays
// in proportion to the text.
const PHONE = /(?<![\w.:/(-])(?:\+|\()?\d[\d\s().-]{5,200}\d(?![\w:/-])/g;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * Free text with anything shaped like an email address or a phone number (seven digits or more)
 * removed. Dates and ids are kept: a run of digits inside a word, a UUID, or a path is not a phone.
 */
export const withoutContacts = (text: string): string =>
  text.replace(EMAIL, "[removed]").replace(PHONE, (m) => (DATE.test(m.trim()) || (m.match(/\d/g) ?? []).length < 7 ? m : "[removed]"));

/** An intent as a payload carries it: contacts removed, and a tainted one marked. */
export const payloadIntent = (intent: string, tainted: boolean): string =>
  `${tainted ? "[written by a run that read untrusted content] " : ""}${withoutContacts(intent)}`.slice(0, 600);

/** The digest as plain text, for an email or a chat message. */
export function digestText(d: Digest): string {
  const lines = [`Enid daily digest for ${d.day} (${d.timeZone})`, ""];
  if (d.needs && d.needs.items.length + d.needs.unread.length) lines.push(needsText(d.needs), "", "In detail", "");
  if (d.urgent.length) {
    lines.push(`Urgent since the last digest (${d.urgent.length + d.urgentMore}):`);
    for (const u of d.urgent) lines.push(`- ${u.kind}: ${u.summary}${u.intent ? ` "${u.intent}"` : ""}${u.link ? ` (${u.link})` : ""}`);
    if (d.urgentMore) lines.push(`- and ${d.urgentMore} more (GET /_enid/api/digests/${d.day})`);
    lines.push("");
  }
  if (d.levels.length) {
    lines.push("Autonomy changes:");
    for (const l of d.levels) lines.push(`- ${l.agent} in ${l.changeClass}: ${l.from} to ${l.to} (${l.why})`);
    lines.push("");
  }
  lines.push(d.open.length ? `Waiting for a person (${d.open.length + d.openMore}):` : "Nothing is waiting for a person.");
  for (const i of d.open)
    lines.push(
      `- ${i.intent} [${i.actor}${i.warnings ? `, ${i.warnings} warning(s)` : ""}] ${i.link}${i.changes.length ? `\n    ${i.changes.slice(0, 3).join("; ")}` : ""}`,
    );
  if (d.openMore) lines.push(`- and ${d.openMore} more at /_enid/approvals`);
  const backend = d.backend ?? [];
  const pending = backend.filter((b) => b.status === "pending");
  const uncertain = backend.filter((b) => b.status === "uncertain");
  const line = (b: BackendDigestItem) =>
    `- ${b.says ?? `${b.operation} (it sends personal data: read it on the approvals page)`} [${b.operation}${b.kind === "delete" ? ", a delete" : ""}, ${b.actor}] ${b.link}`;
  if (pending.length) {
    lines.push("", "Backend writes waiting for a person (Enid cannot undo one once it is sent):");
    for (const b of pending) lines.push(line(b));
  }
  if (uncertain.length) {
    lines.push("", "Backend writes that may or may not have arrived (check in the backend; Enid does not repeat them):");
    for (const b of uncertain) lines.push(line(b));
  }
  if (d.backendMore) lines.push(`- and ${d.backendMore} more backend writes at /_enid/approvals`);
  return lines.join("\n");
}

/** An outbox job's payload for a digest: its day, its text, and its JSON. */
export const digestPayload = (d: Digest): Record<string, string> => ({ day: d.day, text: digestText(d), json: JSON.stringify(d) });

/** The most a digest's payload may be, in bytes: under the outbox's 64 KB cap. */
export const DIGEST_PAYLOAD_MAX = 60_000;

/**
 * The digest cut to fit one outbox job: from the longest of its lists, the oldest waiting change
 * sets, the oldest urgent notices, or the last backend writes are left out (and counted in
 * openMore, urgentMore and backendMore) until its payload fits.
 */
export function fitDigest(d: Digest, max = DIGEST_PAYLOAD_MAX): Digest {
  const out: Digest = { ...d, open: [...d.open], urgent: [...d.urgent] };
  if (d.backend) {
    out.backend = [...d.backend];
    out.backendMore = d.backendMore ?? 0;
  }
  while (utf8Length(JSON.stringify(digestPayload(out))) > max && (out.open.length || out.urgent.length || out.backend?.length)) {
    // Drop a tenth at a time, so a full digest fits in a few passes.
    const backend = out.backend ?? [];
    if (backend.length > out.open.length && backend.length > out.urgent.length) {
      const n = Math.max(1, Math.ceil(backend.length / 10));
      backend.splice(backend.length - n, n);
      out.backendMore = (out.backendMore ?? 0) + n;
    } else if (out.open.length >= out.urgent.length) {
      const n = Math.max(1, Math.ceil(out.open.length / 10));
      out.open.splice(out.open.length - n, n);
      out.openMore += n;
    } else {
      const n = Math.max(1, Math.ceil(out.urgent.length / 10));
      out.urgent.splice(0, n);
      out.urgentMore += n;
    }
  }
  return out;
}

/** An outbox job's payload for an urgent notice. */
export const urgentPayload = (n: UrgentNotice): Record<string, string> => ({
  kind: n.kind,
  text: `Urgent (${n.kind}): ${n.summary}${n.intent ? ` "${n.intent}"` : ""}${n.link ? ` ${n.link}` : ""}`,
  json: JSON.stringify(n),
});

/** Where digests are kept: one per project per day, kept as built. */
export interface DigestStore {
  /** Stores the digest for its day. False, storing nothing, if that day's digest is already kept. */
  saveDigest(projectId: Id, digest: Digest): Promise<boolean>;
  getDigest(projectId: Id, day: string): Promise<Digest | null>;
  /** The newest first. */
  listDigests(projectId: Id, limit: number): Promise<Digest[]>;
}
