/**
 * A second version of Enid's authorization rules, to compare decide() with (policy.test.ts).
 *
 * Its first version was written from the documents alone, by an author who had not read decide().
 * Each difference was settled in SECURITY-MODEL.md §4, and this file follows that text: each step
 * below quotes the rule it implements. When §4 changes, change this from §4, never from the code:
 * a copy of decide() would agree with its mistakes. It authorizes nothing and is not published.
 *
 * Compare `decision` only. `reason` is a sentence for a person, not one of decide()'s reason codes.
 */
import type { Capability, Classification, PolicyDecision, PolicyInput, Role } from "@enidjs/core";

const allow = (reason: string): PolicyDecision => ({ decision: "allow", reason });
const deny = (reason: string): PolicyDecision => ({ decision: "deny", reason });
const askAPerson = (reason: string): PolicyDecision => ({ decision: "require_approval", reason });

const has = <T>(list: readonly T[], value: T): boolean => list.includes(value);

/** "The four propose capabilities: each only stores a change set for review." */
const PROPOSALS: readonly Capability[] = ["pages.write", "data.write", "logic.write", "components.write"];

/** "The three *.manage capabilities." */
const MANAGES: readonly Capability[] = ["links.manage", "agents.manage", "policy.manage"];

/** "Writes are ... Nothing else is a write." */
const WRITES: readonly Capability[] = [...PROPOSALS, "modules.write", "publish", "rollback", ...MANAGES, "backend.write"];

/** §6: "A tainted run loses `publish`, `rollback`, `net.fetch`, `secrets.use`, `links.manage`, `agents.manage`, `policy.manage`, `modules.write`, and `backend.write`." */
const LOST_WHEN_TAINTED: readonly Capability[] = [
  "publish",
  "rollback",
  "net.fetch",
  "secrets.use",
  ...MANAGES,
  "modules.write",
  "backend.write",
];

/** "owner, admin, editor, viewer, highest first" */
const ROLES: readonly Role[] = ["owner", "admin", "editor", "viewer"];

export function reference(input: PolicyInput): PolicyDecision {
  const { actor, capability, classification: change } = input;

  // 1. "Project frozen → deny every write, except the system's rollback."
  if (input.projectFrozen && has(WRITES, capability) && !(actor.type === "system" && capability === "rollback")) {
    return deny("The project is frozen, so every write but the system's own rollback is refused.");
  }

  // 2. "Run tainted → deny every capability in TAINT_REVOKED, whoever runs, the system included."
  if (input.tainted && has(LOST_WHEN_TAINTED, capability)) {
    return deny("This run has read untrusted content, so it has lost this capability.");
  }
  // "It also denies backend.read, unless the operation's input is known to carry no free text."
  if (input.tainted && capability === "backend.read" && input.connectorFreeText !== false) {
    return deny("This run has read untrusted content, and this read's input can carry free text out.");
  }

  // 3. "Change set tainted → deny publish to anyone but a person."
  if (input.changeSetTainted && capability === "publish" && actor.type !== "user") {
    return deny("A tainted run proposed this change, so only a person may approve or publish it.");
  }
  // "Approving without a signed-in person → deny, to anyone, the system included, whatever they are granted."
  if (input.approvalWithoutSignIn) return deny("Only a signed-in person approves a waiting change.");

  // 4. "System → needs no grant. Deny records.own.* and memory.write ..., and any decision that gives a staff role; allow everything else."
  if (actor.type === "system") {
    const notItsOwn: readonly Capability[] = ["records.own.read", "records.own.write", "memory.write"];
    return has(notItsOwn, capability) || input.grantsRole !== undefined
      ? deny("The system is not a visitor or an agent, and has no role to give.")
      : allow("The system acts in-process and is trusted.");
  }

  // 5. "Capability not granted → deny."
  if (!has(input.granted, capability)) return deny("The capability is not granted.");
  // "A linked site: without a live connection that covers this call → deny, whatever it is granted."
  if (actor.type === "app") {
    if (input.linkAccess !== "live" && input.linkAccess !== "referral") return deny("No live connection covers this call.");
    // "A typed referral (linkAccess "referral") opens records.create and nothing else, reads included."
    if (input.linkAccess === "referral" && capability !== "records.create") return deny("A referral only stores itself.");
  }

  // 6. "Deny a role above the decider's own ..., and a value that is not one of these four."
  if (input.grantsRole !== undefined) {
    if (!has(ROLES, input.grantsRole)) return deny("That is not a staff role, so nobody can give it.");
    // "Only a person has a role, so anyone else gives none, and neither does a person with none."
    if (actor.type !== "user" || actor.role === undefined || !has(ROLES, actor.role)) return deny("Whoever has no role gives none.");
    if (ROLES.indexOf(input.grantsRole) < ROLES.indexOf(actor.role)) return deny("Nobody gives a role above their own.");
  }

  // 7. "Connected agent. It answers here for every capability."
  if (actor.type === "delegate") return forConnectedAgent(input);

  // 8. "A form submission (records.create) → allow, but to a linked site only for a typed referral."
  if (capability === "records.create") {
    if (actor.type === "app" && input.linkAccess !== "referral") return deny("Without a typed referral, a linked site only reads.");
    return allow("A form submission, granted by the published form, or a typed referral, granted by the connection.");
  }
  // "Allow only for a visitor and only where the collection's access rule ... is "own"; anyone else is denied."
  if (capability === "records.own.read" || capability === "records.own.write") {
    return actor.type === "visitor" && input.recordAccess === "own"
      ? allow("A visitor's own records, and the collection's rule for this operation is \"own\".")
      : deny('Only a visitor may reach their own records, and only where the collection\'s rule is "own".');
  }
  // "A visitor → deny every other capability, whatever is granted."
  if (actor.type === "visitor") return deny("A visitor is never staff.");

  // 9. "An agent's memory → allow for an agent; deny for anyone else."
  if (capability === "memory.write") {
    return actor.type === "agent" ? allow("An agent may write its own memory.") : deny("Only an agent writes agent memory.");
  }

  switch (actor.type) {
    case "external-agent":
    case "app":
      return forOutsideCaller(capability);
    case "user":
      return forPerson(input, change);
    case "agent":
      return forAgent(input, change);
  }
}

/** 10. "Outside caller (external agent or linked app) → never publish." */
function forOutsideCaller(capability: Capability): PolicyDecision {
  // "backend.write and the four propose capabilities → require_approval."
  if (capability === "backend.write" || has(PROPOSALS, capability)) return askAPerson("An outside caller's write waits for a person.");
  // "Deny publish, rollback, and everything else in TAINT_REVOKED but backend.write."
  if (has(LOST_WHEN_TAINTED, capability)) return deny("An outside caller never publishes, and never does this.");
  return allow("An outside caller may read within what it was granted.");
}

/** 11. "Person → by role. The role limits what is granted and never adds to it." */
function forPerson(input: PolicyInput, change: Classification | undefined): PolicyDecision {
  const { capability } = input;
  // "What is not a write → allow, whatever classification comes with it."
  if (!has(WRITES, capability)) return allow("A person may do what they are granted, where nothing is written.");
  // "publish without a classification → deny." A viewer is denied either way.
  if (capability === "publish" && change === undefined) return deny("A publish cannot be decided without its classification.");

  switch (input.actor.role) {
    case "owner":
    case "admin": {
      // "A write at rung 3 or above, or of code or security class, needs step-up."
      const reachesFar = change !== undefined && (change.rung >= 3 || change.riskClass === "code" || change.riskClass === "security");
      if (!reachesFar || input.stepUp) return allow("Owners and admins may do this.");
      // "Without it, a propose capability → require_approval ...; every other write, and every security-class change → deny."
      return has(PROPOSALS, capability) && change.riskClass !== "security"
        ? askAPerson("It is stored, and waits for an owner or admin who signed in recently.")
        : deny("An owner or admin must sign in again before this change.");
    }
    case "editor":
      // "Deny security class, code class, and rung 6."
      if (change && (change.riskClass === "security" || change.riskClass === "code" || change.rung === 6)) {
        return deny("An editor never makes security or code changes.");
      }
      // "require_approval for backend.write, anything destructive, and rung 3 and above; allow the rest."
      if (capability === "backend.write") return askAPerson("An editor's write to a backend waits for an owner or admin.");
      if (change && (change.destructive || change.rung >= 3)) return askAPerson("This editor's change waits for an owner or admin.");
      return allow("Editors may do this.");
    default:
      // "A viewer, or a person with no role → deny every write. A role that is not one of the four is no role."
      return deny("A viewer, or a person with no role, only reads.");
  }
}

/** 7. "Connected agent (an outside agent acting for one person, through a connection that person made)." */
function forConnectedAgent(input: PolicyInput): PolicyDecision {
  const { capability } = input;
  const person = input.actor.for;
  // "It names no person → deny."
  if (person === undefined) return deny("An agent that acts for nobody does nothing.");
  // "publish, rollback, and everything else in TAINT_REVOKED but backend.write → deny."
  if (capability !== "backend.write" && has(LOST_WHEN_TAINTED, capability)) return deny("A connected agent never does this.");
  // "What they would be refused, it is refused", by rules 8 and 9: a person is neither a visitor nor an agent ...
  if (capability === "records.own.read" || capability === "records.own.write" || capability === "memory.write") {
    return deny("The person it acts for could not do this.");
  }
  // ... and 11, "with their role and without step-up". Rule 8 lets anyone submit a form, which is no write.
  if (has(WRITES, capability)) {
    const asThem: PolicyInput = { ...input, actor: { type: "user", id: person.id, role: person.role }, stepUp: false };
    if (forPerson(asThem, input.classification).decision === "deny") return deny("The person it acts for could not do this.");
    // "Then a write → require_approval, whatever its person may do alone, and everything else → allow."
    return askAPerson("What a connected agent writes waits for a person.");
  }
  return allow("A connected agent may read what its person can.");
}

/** 12. "Agent." */
function forAgent(input: PolicyInput, change: Classification | undefined): PolicyDecision {
  const { capability } = input;
  // "By autonomy level, L1 when none is given."
  const level = input.autonomy ?? "L1";

  // "What is not a write → allow, at every level."
  if (!has(WRITES, capability)) return allow("An agent may do what it is granted, where nothing is written.");

  // "A budget that is given and not positive → deny."
  const budget = input.budgetRemainingUsd;
  if (budget !== undefined && !(budget > 0)) return deny("The agent has no budget left.");

  // "backend.write → require_approval at every level, unless the owner's allowance ... is live; an allowance never covers a delete."
  if (capability === "backend.write") {
    return input.connectorAllowance && !change?.destructive
      ? allow("The owner lets this agent run this exact operation without asking.")
      : askAPerson("An agent's write to a backend waits for a person.");
  }

  const isProposal = has(PROPOSALS, capability);
  // "At L0 → deny the four propose capabilities and publish, whatever the change is and whatever warnings it has."
  if (level === "L0" && (isProposal || capability === "publish")) return deny("At L0 an agent only reads and reports.");
  // "The four propose capabilities → allow."
  if (isProposal) return allow("An agent may propose.");
  // "rollback, modules.write, and the three *.manage capabilities → require_approval."
  if (capability !== "publish") return askAPerson("An agent may do this only with a person's approval.");

  // "publish without a classification → deny."
  if (change === undefined) return deny("A publish cannot be decided without its classification.");
  // "publish of any class but content and structure, of anything destructive, or at rung 3 or above → require_approval, at every level."
  const mayBeAutomatic = (change.riskClass === "content" || change.riskClass === "structure") && !change.destructive && change.rung < 3;
  if (!mayBeAutomatic) return askAPerson("A change of this kind always waits for a person.");
  // "So does a change with a warning."
  if (input.hasWarnings) return askAPerson("The change has a warning, so it waits for a person.");
  // "A change that creates or deletes a page, route, or redirect → require_approval at both."
  if (change.routing) return askAPerson("A person decides which pages exist.");
  // "L2 → allow a low-risk change at rung 0. L3 → allow rung 0 and 1."
  if (level === "L2" && change.rung === 0 && change.lowRisk === true) return allow("At L2 an agent publishes low-risk fixes.");
  if (level === "L3" && change.rung <= 1) return allow("At L3 an agent publishes changes to existing pages.");
  // "L1 → require_approval."
  return askAPerson("The agent's autonomy level does not cover this change.");
}
