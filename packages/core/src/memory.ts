/**
 * Agent memory and event triggers (M4-15; SPEC §19.5; docs/proposals persistent agents, phase 1).
 * Pure code: the shapes a memory entry may have, the limits, the store a host provides, and the
 * events an install may subscribe to.
 *
 * Memory is per install (an agent node), off by default (`memory: false` on the install), and
 * holds three kinds of typed entry, after Hindsight's split of facts and experiences:
 * - fact: something an agent learned about the site ({ subject, predicate, value }). Agents
 *   write these through enid.memory.write, which needs the memory.write capability.
 * - preference: how the owner's decisions went for a kind of change ({ topic, verdict, count }).
 *   Only the framework writes these, from rejections, rollbacks and kept changes, never an agent
 *   (a run cannot forge what the owner wants).
 * - episode: what one run did ({ runId, status, counters }). Only the framework writes these,
 *   when a run finishes.
 * Each entry may carry one note of at most 500 characters. Writing is add, update or ignore
 * (after mem0): a fact with the same subject and predicate closes the old entry (valid_to, after
 * Graphiti) when the value changed and is ignored when it did not; a preference with the same
 * topic and verdict counts up.
 *
 * Security (SECURITY-MODEL R-TAINT, AGENTS.md rule 9):
 * - An entry a tainted run wrote is tainted, computed from the run's stored taint, never taken
 *   from a caller. Reading a tainted entry taints the reader.
 * - Memory reaches a model only as a tool result in a data slot, never in the system prompt.
 * - An owner reads, edits and forgets every entry from the approvals page. Forgetting wipes the
 *   entry's data and note and closes it (the application role has no delete).
 */
import { z } from "zod";
import type { Id } from "./contracts";

export const MEMORY_KINDS = ["fact", "preference", "episode"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** Who wrote an entry. */
export const MEMORY_SOURCES = ["agent", "framework", "owner"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

/** The limits, per install. The database checks the note, the data size, and the live cap too (0025). */
export const MEMORY_LIMITS = Object.freeze({
  /** Characters in one entry's note. */
  note: 500,
  /** Bytes of one entry's data as JSON. */
  dataBytes: 4096,
  /** Live (not closed) entries per install. */
  live: 500,
  /** Live episodes per install: past this the oldest is forgotten. */
  episodes: 100,
  /**
   * Live tainted facts and preferences per install: a tainted run can fill this much and no more,
   * so clean writes never find memory full because of it.
   */
  tainted: 50,
  /** Entries one read returns. */
  read: 50,
});

const Slug = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._:+-]*$/, "Use lowercase letters, digits, and . _ : + -");
const Subject = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "A subject is a node id or a short name: letters, digits, and . _ : / -");

export const MemoryFactData = z
  .object({
    /** What it is about: a node id ("page:home") or a short name ("site"). */
    subject: Subject,
    /** What is said of it: "audience", "tone", "best-day". */
    predicate: Slug,
    value: z.union([z.string().max(200), z.number().finite(), z.boolean()]),
  })
  .strict();
export type MemoryFactData = z.infer<typeof MemoryFactData>;

export const PREFERENCE_VERDICTS = ["rejected", "rolled_back", "kept"] as const;
export const MemoryPreferenceData = z
  .object({
    /** The kind of change: what its operations set (preferenceTopic), e.g. "field.seo.title". */
    topic: Slug,
    verdict: z.enum(PREFERENCE_VERDICTS),
    /** How many times. */
    count: z.number().int().min(1).max(1_000_000),
    /** The latest change set it came from. */
    changeSet: z.string().min(1).max(128),
    /** For a rejection: "wrong" or "not_now". */
    reason: z.enum(["wrong", "not_now"]).optional(),
  })
  .strict();
export type MemoryPreferenceData = z.infer<typeof MemoryPreferenceData>;

export const MemoryEpisodeData = z
  .object({
    runId: z.string().min(1).max(128),
    trigger: z.enum(["manual", "schedule", "event", "threshold"]),
    event: z.string().max(64).optional(),
    status: z.string().min(1).max(40),
    turns: z.number().int().min(0),
    toolCalls: z.number().int().min(0),
    /** Change sets the run proposed. */
    proposed: z.number().int().min(0),
    costUsd: z.number().min(0),
  })
  .strict();
export type MemoryEpisodeData = z.infer<typeof MemoryEpisodeData>;

const DATA_BY_KIND = { fact: MemoryFactData, preference: MemoryPreferenceData, episode: MemoryEpisodeData } as const;

/** An entry's data, checked strictly for its kind. */
export function parseMemoryData(kind: MemoryKind, data: unknown): MemoryFactData | MemoryPreferenceData | MemoryEpisodeData {
  return DATA_BY_KIND[kind].parse(data);
}

/** Bytes of a string as UTF-8 (core has no TextEncoder in its types). */
function utf8Bytes(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Why an entry cannot be stored, as fix instructions; empty when it can. */
export function memoryProblems(kind: unknown, data: unknown, note: unknown): string[] {
  const out: string[] = [];
  if (!(MEMORY_KINDS as readonly unknown[]).includes(kind)) return [`kind is one of ${MEMORY_KINDS.join(", ")}.`];
  const parsed = DATA_BY_KIND[kind as MemoryKind].safeParse(data);
  if (!parsed.success) out.push(...parsed.error.issues.slice(0, 5).map((i) => `data.${i.path.join(".") || "(data)"}: ${i.message}.`));
  else if (utf8Bytes(JSON.stringify(parsed.data)) > MEMORY_LIMITS.dataBytes)
    out.push(`data is larger than ${MEMORY_LIMITS.dataBytes} bytes as JSON. Store less.`);
  if (note !== undefined && note !== null && (typeof note !== "string" || note.length > MEMORY_LIMITS.note))
    out.push(`note is text of at most ${MEMORY_LIMITS.note} characters.`);
  return out;
}

export interface MemoryEntry {
  id: Id;
  projectId: Id;
  /** The install it belongs to: an agent node id. */
  agentNode: string;
  kind: MemoryKind;
  data: MemoryFactData | MemoryPreferenceData | MemoryEpisodeData;
  note: string | null;
  /** Written by a tainted run, or from something a visitor wrote: reading it taints the reader. */
  tainted: boolean;
  source: MemorySource;
  runId: Id | null;
  validFrom: string;
  /** When it stopped being true (a newer fact replaced it, or the owner forgot it). Null while live. */
  validTo: string | null;
  updatedAt: string;
}

export interface NewMemory {
  agentNode: string;
  kind: MemoryKind;
  data: unknown;
  note?: string | null;
  tainted: boolean;
  source: MemorySource;
  runId?: Id | null;
}

/** What remember() did (after mem0). */
export type MemoryWrite = { result: "added" | "updated" | "ignored"; entry: MemoryEntry } | { result: "full" };

export interface MemoryQuery {
  /** Full-text search over the note and data (PostgreSQL full text, no embeddings). */
  text?: string;
  kinds?: readonly MemoryKind[];
  /** At most MEMORY_LIMITS.read. */
  limit?: number;
}

/** Where memory lives: the site's own database, per project and install, under row-level security. */
export interface MemoryStore {
  /**
   * Adds, updates, or ignores one entry (see the file comment), as one step. Refuses ("full") when
   * the install already holds MEMORY_LIMITS.live live entries. An episode past
   * MEMORY_LIMITS.episodes forgets the oldest episode first. A tainted entry never updates a
   * clean one in place: it closes it and is added, so the taint is never lost or spread.
   */
  remember(projectId: Id, entry: NewMemory): Promise<MemoryWrite>;
  /** Live entries of one install, newest first, matching the query. */
  recall(projectId: Id, agentNode: string, query?: MemoryQuery): Promise<MemoryEntry[]>;
  /** Live entries of every install (or one), newest first: the owner's view. */
  listMemory(projectId: Id, query?: { agentNode?: string; limit?: number }): Promise<MemoryEntry[]>;
  getMemory(projectId: Id, id: Id): Promise<MemoryEntry | null>;
  /** The owner's edit of a live entry's note and data. Its taint stays: an edit never clears it. */
  editMemory(projectId: Id, id: Id, change: { note?: string | null; data?: unknown }): Promise<MemoryEntry | null>;
  /** Wipes a live entry's data and note and closes it. False when there is no such live entry. */
  forgetMemory(projectId: Id, id: Id): Promise<boolean>;
}

/* ------------------------------------------------------------------------------------------ */
/* Preference topics                                                                          */
/* ------------------------------------------------------------------------------------------ */

type OpLike = { op: string; path?: readonly (string | number)[]; prop?: string; type?: string };

/**
 * The kind of change a change set is, from its operations: what each one sets, e.g.
 * "field.seo.title", "prop.alt", "instance.remove". Computed, never supplied; at most 64 characters.
 */
export function preferenceTopic(ops: readonly OpLike[]): string {
  const parts = new Set<string>();
  for (const op of ops) {
    if (op.op === "setField") parts.add(`field.${(op.path ?? []).slice(0, 2).map(String).join(".") || "data"}`);
    else if (op.op === "setProp") parts.add(`prop.${op.prop ?? "x"}`);
    else if (op.op === "createNode") parts.add(`create.${op.type ?? "node"}`);
    else if (op.op === "deleteNode") parts.add("delete.node");
    else if (op.op === "addInstance") parts.add("instance.add");
    else if (op.op === "removeInstance") parts.add("instance.remove");
    else if (op.op === "moveInstance") parts.add("instance.move");
  }
  const topic = [...parts]
    .sort()
    .join("+")
    .toLowerCase()
    .replace(/[^a-z0-9._:+-]/g, "-")
    .replace(/^[^a-z0-9]+/, "");
  return (topic || "change").slice(0, 64);
}

/* ------------------------------------------------------------------------------------------ */
/* Event triggers                                                                             */
/* ------------------------------------------------------------------------------------------ */

/**
 * What the site can wake an install for. An install subscribes with `events` (default none);
 * turning one on is a change to its agent node, so a security-class change set a person approves.
 */
export const AGENT_EVENTS = ["change.published", "record.created", "probe.failed", "change.rolled_back"] as const;
export type AgentEvent = (typeof AGENT_EVENTS)[number];
export const AgentEventName = z.enum(AGENT_EVENTS);

/** Events that start from what a visitor wrote: a run they start is tainted from its first turn. */
export const TAINTED_EVENTS: ReadonlySet<AgentEvent> = new Set<AgentEvent>(["record.created"]);

/** Events of one name within this window start one run per install (debounce). */
export const EVENT_DEBOUNCE_MS = 5 * 60_000;

/**
 * The event's id for idempotency: its name and the start of its debounce window, so every event
 * of one name in a window starts one run per install, on every process.
 */
export function eventWindowId(name: AgentEvent, at: Date, windowMs = EVENT_DEBOUNCE_MS): string {
  const start = Math.floor(at.getTime() / windowMs) * windowMs;
  return `${name}@${new Date(start).toISOString()}`;
}

/** The run's idempotency key for an event: one run per event window per install. */
export const eventRunKey = (agentNode: string, eventId: string) => `event:${agentNode}:${eventId}`.slice(0, 255);
