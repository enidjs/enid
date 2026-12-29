/**
 * The in-memory idempotency store: bounded memory for repeated calls (SPEC §8, T-30).
 *
 * It remembers what each completed call answered, so a repeated key is answered again and not run
 * again. Two limits keep it bounded, whatever callers send:
 *   - age: a result is forgotten IDEMPOTENCY_MAX_AGE_MS after its call completed;
 *   - size: past IDEMPOTENCY_MAX_BYTES, results are forgotten early. Reads go first, since running
 *     one again changes nothing. In each case the oldest result of the caller that holds the most
 *     goes, so a caller that fills the store loses its own results, not another caller's.
 * A call still running is held apart from both limits and is never forgotten, so a key never runs
 * twice at once. There is one such entry per running call, and it holds no input or output.
 */
import type { Capability } from "@enidjs/core";
import type { IdempotencyStore, StoredResult } from "./actions";

/** How long a completed call is remembered. */
export const IDEMPOTENCY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** About how much memory one store's results may take. */
export const IDEMPOTENCY_MAX_BYTES = 16 * 1024 * 1024;

/** Counted for each result besides its content, so many small ones are bounded too. */
const ENTRY_BYTES = 1024;

/** Named one by one: a capability added later is kept as a write until someone adds it here. */
const READS: ReadonlySet<Capability> = new Set<Capability>([
  "graph.read",
  "data.read",
  "leads.read",
  "records.own.read",
  "analytics.read",
  "backend.read",
]);

/** Whether a call that needed this capability only reads. */
export const onlyReads = (requires: Capability): boolean => READS.has(requires);

/** About how much memory a value takes, estimated high. Stops counting once past `limit`. */
function sizeOf(value: unknown, limit: number): number {
  let bytes = 0;
  const seen = new Set<object>();
  const todo: unknown[] = [value];
  while (todo.length > 0 && bytes <= limit) {
    const v = todo.pop();
    bytes += 16;
    if (typeof v === "string") bytes += 2 * v.length;
    if (v === null || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    bytes += 64;
    if (v instanceof ArrayBuffer) bytes += v.byteLength;
    else if (ArrayBuffer.isView(v)) todo.push(v.buffer);
    else if (Array.isArray(v) || v instanceof Set) for (const x of v) todo.push(x);
    else if (v instanceof Map) for (const [k, x] of v) todo.push(k, x);
    else
      for (const [k, x] of Object.entries(v)) {
        bytes += 2 * k.length;
        todo.push(x);
      }
  }
  return bytes;
}

export interface MemoryIdempotencyOptions {
  /** Default: IDEMPOTENCY_MAX_AGE_MS. */
  maxAgeMs?: number;
  /** Default: IDEMPOTENCY_MAX_BYTES. */
  maxBytes?: number;
  /** The time in milliseconds, for tests. */
  now?: () => number;
}

interface Kept {
  stored: StoredResult;
  bytes: number;
  expires: number;
  caller: string;
}
/** What one caller holds: the ids of its results, oldest first, and their size. */
interface Share {
  bytes: number;
  ids: Set<string>;
}

export function memoryIdempotencyStore(options: MemoryIdempotencyOptions = {}): IdempotencyStore {
  const { maxAgeMs = IDEMPOTENCY_MAX_AGE_MS, maxBytes = IDEMPOTENCY_MAX_BYTES, now = Date.now } = options;
  for (const [name, n] of Object.entries({ maxAgeMs, maxBytes }))
    if (!(Number.isFinite(n) && n > 0))
      throw new Error(`memoryIdempotencyStore: ${name} must be a number above 0. Leave it out for the default.`);

  const running = new Set<string>();
  /** In the order the calls completed, which is also the order they expire. */
  const kept = new Map<string, Kept>();
  const reads = new Map<string, Share>();
  const writes = new Map<string, Share>();
  let total = 0;

  const idOf = (scope: string, key: string) => `${scope}#${key}`;
  /** The runner's scope is project|actor|action, and an action id holds no "|": one share per caller, whatever it calls. */
  const callerOf = (scope: string) => (scope.includes("|") ? scope.slice(0, scope.lastIndexOf("|")) : scope);
  const sharesOf = (stored: StoredResult) => (stored.read ? reads : writes);

  function forget(id: string): void {
    const e = kept.get(id);
    if (!e) return;
    kept.delete(id);
    total -= e.bytes;
    const shares = sharesOf(e.stored);
    const share = shares.get(e.caller) as Share;
    share.ids.delete(id);
    share.bytes -= e.bytes;
    if (share.ids.size === 0) shares.delete(e.caller);
  }

  function forgetExpired(): void {
    const at = now();
    for (const [id, e] of kept) {
      if (e.expires > at) return;
      forget(id);
    }
  }

  function makeRoom(): void {
    while (total > maxBytes) {
      let largest: Share | undefined;
      for (const share of (reads.size > 0 ? reads : writes).values()) if (!largest || share.bytes > largest.bytes) largest = share;
      const oldest = largest?.ids.values().next().value;
      if (oldest === undefined) return;
      forget(oldest);
    }
  }

  return {
    async claim(scope, key) {
      forgetExpired();
      const id = idOf(scope, key);
      if (running.has(id)) return { state: "in_progress" };
      const e = kept.get(id);
      if (e) return { state: "done", stored: e.stored };
      running.add(id);
      return { state: "claimed" };
    },

    async complete(scope, key, result) {
      const id = idOf(scope, key);
      const caller = callerOf(scope);
      let stored = result;
      const measure = () => ENTRY_BYTES + 2 * (id.length + caller.length) + sizeOf(stored, maxBytes);
      let bytes = measure();
      // One result larger than the whole store: a read is run again, and a write keeps only that it ran.
      if (bytes > maxBytes && !stored.read) {
        stored = { ...result, result: { ok: false, status: 409, error: TOO_LARGE } };
        bytes = measure();
      }
      forgetExpired();
      running.delete(id);
      forget(id);
      if (bytes > maxBytes) return;
      kept.set(id, { stored, bytes, expires: now() + maxAgeMs, caller });
      const shares = sharesOf(stored);
      const share = shares.get(caller) ?? { bytes: 0, ids: new Set<string>() };
      share.ids.add(id);
      share.bytes += bytes;
      shares.set(caller, share);
      total += bytes;
      makeRoom();
    },

    async release(scope, key) {
      const id = idOf(scope, key);
      running.delete(id);
      forget(id);
    },
  };
}

const TOO_LARGE =
  "A call with this Idempotency-Key already ran, and its result was too large to keep. It was not run again. Check what it changed, and use a new key only to run it again.";
