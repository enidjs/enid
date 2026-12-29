/**
 * Action contracts, telemetry, and checks (BUILD_PLAN M3-11; SPEC §19.2). Pure code.
 *
 * - Contracts: an action exposed beyond "private" must declare an output schema and service
 *   objectives (p95 latency, error rate); a private one may. Its monitor input, if any, must pass
 *   its input schema. One exposed to "anonymous" only reads, and says it holds no personal data.
 * - Contract tests are generated from the input schema: inputs that must be refused (not an
 *   object, an unknown key, each field missing or of the wrong type) and the monitor input, which
 *   must be accepted. They run with no side effect: only the schema is called.
 * - Telemetry: each call adds to an hourly row per action (calls, errors, latency in buckets,
 *   cost). p95 comes from the buckets, so rows can be added together across instances.
 * - Checks: the API Monitor and the SEO scanner record runs of results, each saying what to fix.
 */
import { z } from "zod";
import { ANONYMOUS_CAPABILITIES } from "./anonymous";
import type { ActionDef, Capability } from "./contracts";
import { maintenanceProblems } from "./maintenance";
import { sharedFormatProblems } from "./network";

/* ------------------------------------------------------------------------------------------ */
/* Contracts                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface ActionObjectives {
  /** 95th percentile latency, in milliseconds. */
  p95Ms: number;
  /** The share of calls that may fail, from 0 to 1 (0.01 is 1%). */
  errorRate: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each action has its own types
type AnyAction = ActionDef<any, any>;

/**
 * Capabilities that open data about people by what they are: leads with their personal fields, and
 * a visitor's own records. Not data.read, which withholds personal fields, nor records.create,
 * where it depends on the form.
 */
const OPENS_PERSONAL: ReadonlySet<Capability> = new Set<Capability>(["leads.read", "records.own.read", "records.own.write"]);

/** Problems with an action's contract, each a sentence that says what to add or change. */
export function actionContractProblems(def: AnyAction): string[] {
  const out: string[] = [];
  const at = `Action "${def.id}"`;
  const exposed = (def.expose ?? "private") !== "private";
  if (exposed && !def.output)
    out.push(`${at} is exposed (${def.expose}), so it needs an output schema: add output: z.object({ ... }).strict().`);
  if (exposed && !def.objectives)
    out.push(`${at} is exposed (${def.expose}), so it needs service objectives: add objectives: { p95Ms: 500, errorRate: 0.01 }.`);
  if (def.expose === "linked" && !def.dataClasses?.length)
    out.push(
      `${at} is exposed to connected sites, so it must say what data it handles: add dataClasses: ["public"], ["business"], or ["personal"] (several if it handles several).`,
    );
  else if (def.expose === "linked" && OPENS_PERSONAL.has(def.requires) && !def.dataClasses?.includes("personal"))
    out.push(
      `${at} is exposed to connected sites and requires "${def.requires}", which opens data about people: add "personal" to its dataClasses.`,
    );
  if (def.expose === "anonymous") {
    // Anyone may call it, so it reads, and holds nothing about people.
    if (!def.dataClasses?.length)
      out.push(`${at} is exposed to anyone, so it must say what data it handles: add dataClasses: ["public"] or ["business"].`);
    else if (def.dataClasses.includes("personal"))
      out.push(`${at} handles personal data, so it cannot be exposed to anyone. Use expose: "private" or "linked".`);
    if (!ANONYMOUS_CAPABILITIES.includes(def.requires))
      out.push(
        `${at} is exposed to anyone, so it may only read: require ${ANONYMOUS_CAPABILITIES.map((c) => `"${c}"`).join(" or ")}, not "${def.requires}". For more, use expose: "private", or a form to take in details.`,
      );
  }
  out.push(...sharedFormatProblems(def));
  const o = def.objectives;
  if (o !== undefined) {
    if (!o || typeof o !== "object" || Object.keys(o).some((k) => k !== "p95Ms" && k !== "errorRate"))
      out.push(`${at}: objectives is { p95Ms, errorRate }.`);
    else {
      if (!(Number.isInteger(o.p95Ms) && o.p95Ms >= 1 && o.p95Ms <= 600_000))
        out.push(`${at}: objectives.p95Ms is a whole number of milliseconds from 1 to 600000.`);
      if (!(typeof o.errorRate === "number" && o.errorRate >= 0 && o.errorRate <= 1))
        out.push(`${at}: objectives.errorRate is a share from 0 to 1, e.g. 0.01 for 1%.`);
    }
  }
  out.push(...maintenanceProblems(def.id, def.maintenance));
  if (def.monitor !== undefined) {
    const r = def.input.safeParse(def.monitor?.input);
    if (!r.success)
      out.push(
        `${at}: monitor.input does not pass the action's input schema (${r.error.issues[0]?.message ?? "invalid"}). Give an input the action accepts.`,
      );
  }
  return out;
}

export interface ContractCase {
  name: string;
  input: unknown;
  /** Whether the input schema must accept it. */
  accept: boolean;
}

const unwrap = (t: z.ZodType): { inner: z.ZodType; optional: boolean } => {
  let inner: z.ZodType = t;
  let optional = false;
  for (let i = 0; i < 10; i++) {
    if (inner instanceof z.ZodOptional || inner instanceof z.ZodDefault) {
      optional = true;
      inner = (inner as unknown as { unwrap(): z.ZodType }).unwrap();
    } else if (inner instanceof z.ZodNullable) inner = (inner as unknown as { unwrap(): z.ZodType }).unwrap();
    else break;
  }
  return { inner, optional };
};

/** A value of the wrong type for a schema, or undefined when no simple one is known. */
function wrongValue(t: z.ZodType): unknown {
  if (t instanceof z.ZodString || t instanceof z.ZodEnum || t instanceof z.ZodLiteral) return 12345;
  if (t instanceof z.ZodNumber) return "not a number";
  if (t instanceof z.ZodBoolean) return "yes";
  if (t instanceof z.ZodArray) return { not: "a list" };
  if (t instanceof z.ZodObject) return "not an object";
  return undefined;
}

/** Contract tests from an action's input schema: inputs it must refuse, and the monitor input it must accept. */
export function contractCases(def: AnyAction): ContractCase[] {
  const cases: ContractCase[] = [
    { name: "an input that is not an object is refused", input: "not an object", accept: false },
    { name: "a list is refused", input: [], accept: false },
  ];
  const base = def.monitor?.input;
  if (def.monitor) cases.push({ name: "the monitor input is accepted", input: base, accept: true });
  if (def.input instanceof z.ZodObject && base && typeof base === "object" && !Array.isArray(base)) {
    const shape = (def.input as z.ZodObject<z.ZodRawShape>).shape;
    cases.push({ name: "an unknown key is refused", input: { ...(base as object), enidUnknownKey: 1 }, accept: false });
    for (const [key, field] of Object.entries(shape)) {
      const { inner, optional } = unwrap(field as z.ZodType);
      if (!optional) {
        const rest = Object.fromEntries(Object.entries(base as Record<string, unknown>).filter(([k]) => k !== key));
        cases.push({ name: `a missing ${key} is refused`, input: rest, accept: false });
      }
      const wrong = wrongValue(inner);
      if (wrong !== undefined)
        cases.push({ name: `${key} of the wrong type is refused`, input: { ...(base as object), [key]: wrong }, accept: false });
    }
  }
  return cases;
}

/** Runs the generated contract tests; each problem names the case that did not hold. */
export function contractProblems(def: AnyAction): string[] {
  return contractCases(def)
    .filter((c) => def.input.safeParse(c.input).success !== c.accept)
    .map((c) =>
      c.accept
        ? `Action "${def.id}": ${c.name}, but the input schema refuses it. Fix monitor.input or the schema.`
        : `Action "${def.id}": ${c.name}, but the input schema accepts it. Make the schema strict (z.object({...}).strict()) and its fields required or typed.`,
    );
}

/* ------------------------------------------------------------------------------------------ */
/* Telemetry                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** Upper bounds of the latency buckets, in milliseconds; the last bucket takes the rest. */
export const LATENCY_BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000] as const;
export const BUCKET_COUNT = LATENCY_BUCKETS_MS.length + 1;

export const bucketOf = (ms: number) => {
  const i = LATENCY_BUCKETS_MS.findIndex((b) => ms <= b);
  return i === -1 ? LATENCY_BUCKETS_MS.length : i;
};

export interface ActionCall {
  ms: number;
  /** False when the action threw or returned output that broke its schema. Refusals are not errors. */
  ok: boolean;
  costUsd?: number;
}

/** One action's calls in one hour. */
export interface ActionMetric {
  action: string;
  /** The hour's start, ISO (UTC). */
  hour: string;
  calls: number;
  errors: number;
  /** Calls per latency bucket (LATENCY_BUCKETS_MS). */
  buckets: number[];
  totalMs: number;
  costUsd: number;
}

export interface ActionMetricsStore {
  /** Adds one call to its action's hourly row. */
  recordActionCall(projectId: string, action: string, at: Date, call: ActionCall): Promise<void>;
  /** Rows from the last `hours` hours, oldest first. */
  actionMetrics(projectId: string, hours: number): Promise<ActionMetric[]>;
}

export const hourOf = (at: Date) => `${at.toISOString().slice(0, 13)}:00:00.000Z`;

/** The 95th percentile as the upper bound of the bucket it falls in; null with no calls. */
export function p95Of(buckets: readonly number[]): number | null {
  const calls = buckets.reduce((n, b) => n + b, 0);
  if (calls === 0) return null;
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i] ?? 0;
    if (seen >= 0.95 * calls) return i < LATENCY_BUCKETS_MS.length ? (LATENCY_BUCKETS_MS[i] as number) : Infinity;
  }
  return Infinity;
}

export interface ActionSummary {
  action: string;
  calls: number;
  errors: number;
  errorRate: number;
  p95Ms: number | null;
  costUsd: number;
}

/** Adds rows up per action. */
export function summarize(rows: readonly ActionMetric[]): ActionSummary[] {
  const by = new Map<string, { calls: number; errors: number; buckets: number[]; costUsd: number }>();
  for (const r of rows) {
    const s = by.get(r.action) ?? { calls: 0, errors: 0, buckets: Array<number>(BUCKET_COUNT).fill(0), costUsd: 0 };
    s.calls += r.calls;
    s.errors += r.errors;
    r.buckets.forEach((n, i) => (s.buckets[i] = (s.buckets[i] ?? 0) + n));
    s.costUsd = Math.round((s.costUsd + r.costUsd) * 1e6) / 1e6;
    by.set(r.action, s);
  }
  return [...by]
    .map(([action, s]) => ({
      action,
      calls: s.calls,
      errors: s.errors,
      errorRate: s.calls ? s.errors / s.calls : 0,
      p95Ms: p95Of(s.buckets),
      costUsd: s.costUsd,
    }))
    .sort((a, b) => (a.action < b.action ? -1 : 1));
}

/** Where an action misses its objectives over the rows given; at least `minCalls` calls are needed to judge. */
export function objectiveProblems(def: AnyAction, summary: ActionSummary | undefined, minCalls = 20): string[] {
  const o = def.objectives;
  if (!o || !summary || summary.calls < minCalls) return [];
  const out: string[] = [];
  if (summary.p95Ms !== null && summary.p95Ms > o.p95Ms)
    out.push(
      `Action "${def.id}": p95 latency is over ${summary.p95Ms === Infinity ? "30000" : summary.p95Ms} ms, above its objective of ${o.p95Ms} ms (${summary.calls} calls).`,
    );
  if (summary.errorRate > o.errorRate)
    out.push(
      `Action "${def.id}": ${(summary.errorRate * 100).toFixed(1)}% of ${summary.calls} calls failed, above its objective of ${(o.errorRate * 100).toFixed(1)}%.`,
    );
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Checks                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export const MONITOR_KINDS = ["form", "calculator", "page", "action", "contract", "objective", "seo"] as const;
export type MonitorKind = (typeof MONITOR_KINDS)[number];

export interface MonitorResult {
  kind: MonitorKind;
  /** What was checked: "form:quote", "page:/about", "action:leads.refer". */
  target: string;
  ok: boolean;
  /** Each a sentence that says what to fix. */
  problems: string[];
  ms: number;
}

export interface MonitorRun {
  id: string;
  /** "monitor" (forms, calculators, pages, actions) or "seo". */
  source: "monitor" | "seo";
  at: string;
  /** The version that was checked. */
  version: string | null;
  passed: number;
  failed: number;
  results: MonitorResult[];
}

export interface MonitorStore {
  saveMonitorRun(projectId: string, run: MonitorRun): Promise<void>;
  /** Newest first. */
  listMonitorRuns(projectId: string, limit: number, source?: MonitorRun["source"]): Promise<MonitorRun[]>;
}
