/**
 * The inputs decide() and the reference (reference.ts) are compared on: every combination of the
 * representative values below, and the named properties checked on the same combinations.
 *
 * Each field of PolicyInput has its values here, chosen so that every rule in SECURITY-MODEL.md §4
 * can apply and not apply. An input decide() starts to read needs its values here too: the type of
 * Values fails to compile until it has them.
 */
import { CAPABILITIES, type Capability, type Classification, type PolicyInput, type Role } from "@enidjs/core";

export type Decide = (input: PolicyInput) => { decision: string };

/** The values each field takes. The keys are PolicyInput's own, so a new field must be added here. */
export type Values = {
  readonly [K in Exclude<keyof PolicyInput, "granted">]-?: readonly PolicyInput[K][];
} & {
  /** Whether the capability asked for is the only one granted, or every other one is. */
  readonly granted: readonly boolean[];
};

/** A role the type forbids, as a stored string or an adapter could still hand one over. */
const NOT_A_ROLE = "superadmin" as Role;

const actors: PolicyInput["actor"][] = [
  ...(["owner", "admin", "editor", "viewer", undefined, NOT_A_ROLE] as (Role | undefined)[]).map((role) => ({
    type: "user" as const,
    id: "u",
    ...(role ? { role } : {}),
  })),
  { type: "agent", id: "a", runId: "run-1" },
  { type: "external-agent", id: "x", tier: "linked" },
  { type: "app", id: "p", tier: "linked" },
  { type: "system", id: "s" },
  { type: "visitor", id: "v" },
  ...(["owner", "editor", "viewer", undefined, NOT_A_ROLE] as (Role | undefined)[]).map((role) => ({
    type: "delegate" as const,
    id: "d",
    for: { type: "user" as const, id: "u", ...(role ? { role } : {}) },
  })),
  { type: "delegate", id: "d" },
];

const RUNGS = [0, 1, 2, 3, 4, 5, 6] as const;
const RISKS = ["content", "structure", "data", "logic", "code", "security"] as const;
const classification = (
  rung: Classification["rung"],
  riskClass: Classification["riskClass"],
  marks: Partial<Pick<Classification, "destructive" | "routing" | "lowRisk">> = {},
): Classification => ({ rung, riskClass, destructive: false, routing: false, lowRisk: false, touched: [], ...marks });

const both = [false, true] as const;

/** Every classification the types allow, those classify() never makes included; and none at all. */
const everyClassification: (Classification | undefined)[] = [undefined];
for (const rung of RUNGS)
  for (const riskClass of RISKS)
    for (const destructive of both)
      for (const routing of both)
        for (const lowRisk of both) everyClassification.push(classification(rung, riskClass, { destructive, routing, lowRisk }));

/** The full set: 51 billion inputs, every value of the reduced sets among them. It runs nightly, split over workers (policy-full.ts). */
export const FULL: Values = {
  actor: actors,
  capability: CAPABILITIES,
  granted: [true, false],
  classification: everyClassification,
  autonomy: [undefined, "L0", "L1", "L2", "L3"],
  hasWarnings: both,
  tainted: both,
  changeSetTainted: both,
  approvalWithoutSignIn: both,
  budgetRemainingUsd: [undefined, -1, Number.NaN, 0, 0.01],
  grantsRole: [undefined, "viewer", "editor", "admin", "owner", NOT_A_ROLE],
  recordAccess: [undefined, "none", "own"],
  connectorFreeText: [undefined, false, true],
  connectorAllowance: both,
  linkAccess: [undefined, "none", "live", "referral"],
  stepUp: both,
  projectFrozen: both,
};

/**
 * The reduced sets, for every pull request: 64 million inputs, the same ones every time. `changes`
 * takes every classification with what decides a proposal or a publish; `callers` takes the other
 * inputs, with the classifications the rules tell apart.
 */
export const REDUCED: Readonly<Record<"changes" | "callers", Values>> = {
  changes: {
    ...FULL,
    granted: [true],
    approvalWithoutSignIn: [false],
    budgetRemainingUsd: [undefined],
    grantsRole: [undefined],
    recordAccess: [undefined],
    connectorFreeText: [undefined],
    projectFrozen: [false],
  },
  callers: {
    ...FULL,
    classification: [
      undefined,
      classification(0, "content"),
      classification(3, "data", { destructive: true }),
      classification(0, "security"),
    ],
    autonomy: [undefined, "L0", "L3"],
    hasWarnings: [false],
    recordAccess: [undefined, "own"],
    connectorFreeText: [undefined, false],
    connectorAllowance: [true],
  },
};

/**
 * Each actor, with each value of linkAccess where it is a linked site. Only a linked site's calls
 * read it (policy.test.ts checks that apart), so the others have it once: absent.
 */
const callersOf = (v: Values): [PolicyInput["actor"], PolicyInput["linkAccess"]][] =>
  v.actor.flatMap((actor) =>
    (actor.type === "app" ? v.linkAccess : [undefined]).map((l): ReturnType<typeof callersOf>[number] => [actor, l]),
  );

export const sizeOf = (v: Values): number => {
  const others = Object.entries(v).filter(([name]) => name !== "actor" && name !== "linkAccess");
  return others.reduce((n, [, values]) => n * values.length, callersOf(v).length);
};

/* ---------------- the comparison ---------------- */

export interface Difference {
  /** Who, what, and the two answers. */
  what: string;
  count: number;
  example: PolicyInput;
}

export interface Outcome {
  inputs: number;
  differences: Difference[];
  /** Named properties that decide() broke, with the first input that broke each. */
  broken: Difference[];
}

const RANK: Readonly<Record<string, number>> = { deny: 0, require_approval: 1, allow: 2 };
const LEVELS = ["L0", "L1", "L2", "L3"] as const;

/**
 * The properties that must hold for every input, whatever the rules become. Each is stated in
 * SECURITY-MODEL.md §4 under the same name.
 */
export const PROPERTIES = {
  ungranted: "Nothing ungranted is allowed or held for approval, except to the system",
  taint: "Taint, of the run or of the change set, never permits more",
  freeze: "A freeze never permits more",
  autonomy: "A lower autonomy level never permits more",
  unclassified: "An unclassified publish is refused, except to the system",
  approval: "Only a signed-in person approves a waiting change",
  delegate: "A connected agent's write is never allowed: it is refused, or it waits for a person",
  link: "A linked site without a live connection for the call gets nothing, and with one it is allowed only to read, and never publishes",
  referral: "A linked site stores something only by a typed referral, which opens nothing else",
} as const;

const show = (a: PolicyInput["actor"]) =>
  a.type === "user" ? (a.role ?? "a person with no role") : a.type === "delegate" ? `a delegate for ${a.for?.role ?? "nobody"}` : a.type;

/** What is not a write (SECURITY-MODEL.md §4, "Nothing else is a write"). Anything not named here counts as one. */
const NOT_WRITES: ReadonlySet<Capability> = new Set<Capability>([
  "graph.read",
  "data.read",
  "leads.read",
  "analytics.read",
  "backend.read",
  "records.create",
  "records.own.read",
  "records.own.write",
  "memory.write",
  "net.fetch",
  "secrets.use",
]);

/** What a linked site may be allowed: to read. Anything not named here is more than that. */
const READS: ReadonlySet<Capability> = new Set<Capability>(["graph.read", "data.read", "leads.read", "analytics.read", "backend.read"]);

/**
 * Runs decide() and the reference on every combination of `values`. `shard` takes one part of
 * `of`: the parts are disjoint and together are the whole.
 */
export function compare(decide: Decide, reference: Decide, values: Values, shard = 0, of = 1): Outcome {
  const differences = new Map<string, Difference>();
  const broken = new Map<string, Difference>();
  const note = (into: Map<string, Difference>, what: string, input: PolicyInput) => {
    const seen = into.get(what);
    if (seen) seen.count++;
    else into.set(what, { what, count: 1, example: { ...input } });
  };

  // The three that a property compares across are the innermost, so their answers sit side by side.
  const { autonomy, tainted, projectFrozen } = values;
  const answers: number[] = new Array<number>(autonomy.length * tainted.length * projectFrozen.length).fill(0);
  const at = (l: number, t: number, f: number) => (l * tainted.length + t) * projectFrozen.length + f;
  const levelOf = autonomy.map((l) => LEVELS.indexOf(l ?? "L1"));

  let inputs = 0;
  let part = 0;
  for (const [actor, linkAccess] of callersOf(values))
    for (const classification of values.classification)
      for (const capability of values.capability) {
        if (part++ % of !== shard) continue;
        const only: Capability[] = [capability];
        const others = CAPABILITIES.filter((c) => c !== capability);
        for (const isGranted of values.granted)
          for (const hasWarnings of values.hasWarnings)
            for (const budgetRemainingUsd of values.budgetRemainingUsd)
              for (const grantsRole of values.grantsRole)
                for (const recordAccess of values.recordAccess)
                  for (const connectorFreeText of values.connectorFreeText)
                    for (const connectorAllowance of values.connectorAllowance)
                      for (const stepUp of values.stepUp)
                        for (const approvalWithoutSignIn of values.approvalWithoutSignIn) {
                          /** The same input with a clean change set, for the taint property. */
                          let clean: number[] | null = null;
                          for (const changeSetTainted of values.changeSetTainted) {
                            const input: PolicyInput = {
                              actor,
                              granted: isGranted ? only : others,
                              capability,
                              classification,
                              autonomy: undefined,
                              hasWarnings,
                              tainted: false,
                              changeSetTainted,
                              approvalWithoutSignIn,
                              budgetRemainingUsd,
                              grantsRole,
                              recordAccess,
                              connectorFreeText,
                              connectorAllowance,
                              linkAccess,
                              stepUp,
                              projectFrozen: false,
                            };
                            for (let l = 0; l < autonomy.length; l++)
                              for (let t = 0; t < tainted.length; t++)
                                for (let f = 0; f < projectFrozen.length; f++) {
                                  input.autonomy = autonomy[l];
                                  input.tainted = tainted[t];
                                  input.projectFrozen = projectFrozen[f];
                                  inputs++;
                                  const mine = decide(input).decision;
                                  const theirs = reference(input).decision;
                                  if (mine !== theirs)
                                    note(differences, `${show(actor)}, ${capability}: decide() ${mine}, reference ${theirs}`, input);
                                  const rank = RANK[mine] ?? 3;
                                  answers[at(l, t, f)] = rank;
                                  if (rank > 0 && actor.type !== "system") {
                                    if (!isGranted) note(broken, PROPERTIES.ungranted, input);
                                    if (capability === "publish" && !classification) note(broken, PROPERTIES.unclassified, input);
                                  }
                                  if (rank > 0 && approvalWithoutSignIn) note(broken, PROPERTIES.approval, input);
                                  if (rank > 1 && actor.type === "delegate" && !NOT_WRITES.has(capability))
                                    note(broken, PROPERTIES.delegate, input);
                                  if (
                                    rank > 0 &&
                                    actor.type === "app" &&
                                    ((linkAccess !== "live" && linkAccess !== "referral") || capability === "publish")
                                  )
                                    note(broken, PROPERTIES.link, input);
                                  if (rank > 1 && actor.type === "app" && !READS.has(capability) && capability !== "records.create")
                                    note(broken, PROPERTIES.link, input);
                                  if (rank > 0 && actor.type === "app" && (capability === "records.create") !== (linkAccess === "referral"))
                                    note(broken, PROPERTIES.referral, input);
                                  if (t > 0 && rank > (answers[at(l, 0, f)] ?? 0)) note(broken, PROPERTIES.taint, input);
                                  if (f > 0 && rank > (answers[at(l, t, 0)] ?? 0)) note(broken, PROPERTIES.freeze, input);
                                  if (clean && rank > (clean[at(l, t, f)] ?? 0)) note(broken, PROPERTIES.taint, input);
                                  for (let k = 0; k < l; k++) {
                                    const [was, is] = [answers[at(k, t, f)] ?? 0, rank];
                                    const [low, high] = (levelOf[k] ?? 0) <= (levelOf[l] ?? 0) ? [was, is] : [is, was];
                                    if (low > high) note(broken, PROPERTIES.autonomy, input);
                                  }
                                }
                            clean ??= [...answers];
                          }
                        }
      }
  const byCount = (m: Map<string, Difference>) => [...m.values()].sort((a, b) => b.count - a.count);
  return { inputs, differences: byCount(differences), broken: byCount(broken) };
}

/** Differences as text for a failed test: what differs, how often, and an input that shows it. */
export const report = (list: readonly Difference[]): string =>
  list
    .slice(0, 40)
    .map((d) => {
      const { granted, ...rest } = d.example;
      return `  ${d.what} (${d.count} inputs), for example ${JSON.stringify({ ...rest, granted: granted.includes(rest.capability) })}`;
    })
    .join("\n") + (list.length > 40 ? `\n  and ${list.length - 40} more` : "");
