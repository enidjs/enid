/**
 * Backend operations in memory (BUILD_PLAN B1-5), for development and tests. The same rules as the
 * PostgreSQL store (packages/postgres/src/backend-operations.ts, migration 0027): nothing is changed
 * or removed; each slot (decision, start, end) holds one step, in order; and an allowance's day is
 * counted and checked in the same step as the insert. Each method runs to its end without an
 * await, so two calls never interleave.
 */
import {
  BACKEND_LIST_LIMIT,
  backendStatus,
  decodeCursor,
  encodeCursor,
  stepNeeds,
  stepSlot,
  type AllowanceUse,
  type BackendOperation,
  type BackendOperationStore,
  type BackendStepRecord,
  type Id,
  type NewBackendOperation,
} from "@enidjs/core";

export function memoryBackendOperations(now: () => Date = () => new Date()): BackendOperationStore {
  const ops: NewBackendOperation[] = [];
  const steps: BackendStepRecord[] = [];
  const clone = <T>(v: T): T => structuredClone(v);
  const view = (o: NewBackendOperation): BackendOperation => {
    const own = steps.filter((s) => s.operationId === o.id).map(clone);
    return { ...clone(o), status: backendStatus(own), steps: own };
  };
  const use = (projectId: Id, agent: Id, connector: string, operation: string, since: string, dayStart: string): AllowanceUse => {
    const t = (iso: string) => Date.parse(iso);
    const mine = ops.filter((o) => o.projectId === projectId && o.actor.id === agent && o.connector === connector && o.operation === operation);
    const from = Math.max(t(since), t(dayStart));
    return {
      usedToday: mine.filter((o) => o.viaAllowance && t(o.createdAt) >= from).length,
      ended: mine.some(
        (o) =>
          t(o.createdAt) >= t(since) &&
          steps.some((s) => s.operationId === o.id && (s.step === "rejected" || s.step === "failed" || s.step === "uncertain")),
      ),
    };
  };

  return {
    async insertBackendOperation(op, allowance) {
      if (ops.some((o) => o.id === op.id)) throw new Error(`Backend operation ${op.id} is already recorded (duplicate key).`);
      if (!allowance && op.viaAllowance) throw new Error("An operation an allowance approves is recorded with that allowance's check.");
      if (allowance && !op.viaAllowance) throw new Error("An allowance check is for an operation an allowance approves.");
      if (op.viaAllowance && (op.kind !== "write" || op.tainted || op.actor.type !== "agent"))
        throw new Error("An allowance covers only an agent's untainted write.");
      const clear = op.sealed === null && op.input !== null && op.says !== null;
      const sealed = op.sealed !== null && op.input === null && op.says === null;
      if (!clear && !sealed) throw new Error("An operation's input and sentence are in the clear or sealed, never both and never neither.");
      if (allowance) {
        const u = use(op.projectId, op.actor.id, op.connector, op.operation, allowance.since, allowance.dayStart);
        if (u.ended || u.usedToday >= allowance.perDay) return false;
      }
      ops.push(clone({ ...op, createdAt: now().toISOString() }));
      return true;
    },

    async appendBackendStep(projectId, step) {
      const op = ops.find((o) => o.id === step.operationId && o.projectId === projectId);
      if (!op) return false;
      const have = steps.filter((s) => s.operationId === op.id);
      const need = stepNeeds(step.step);
      if (have.some((s) => stepSlot(s.step) === stepSlot(step.step)) || (need !== null && !have.some((s) => s.step === need))) return false;
      steps.push({
        ...step,
        by: step.by.slice(0, 220),
        reason: step.reason ? step.reason.slice(0, 500) : null,
        at: now().toISOString(),
      });
      return true;
    },

    async getBackendOperation(projectId, id) {
      const op = ops.find((o) => o.id === id && o.projectId === projectId);
      return op ? view(op) : null;
    },

    async listBackendOperations(projectId, query = {}) {
      const limit = Number.isInteger(query.limit) && (query.limit as number) >= 1 ? Math.min(query.limit as number, BACKEND_LIST_LIMIT) : 50;
      const after = query.cursor ? decodeCursor(query.cursor) : null;
      if (query.cursor && !after) throw new Error("That cursor is not one this list returned. Start again without it.");
      const order = ops
        .map((o, i) => ({ o, i }))
        .filter(({ o }) => o.projectId === projectId)
        .sort((a, b) => b.o.createdAt.localeCompare(a.o.createdAt) || b.i - a.i);
      let start = 0;
      if (after) {
        const at = order.findIndex(({ o }) => o.id === after.id);
        start = at < 0 ? order.length : at + 1;
      }
      const matching = order
        .slice(start)
        .map(({ o }) => view(o))
        .filter((o) => query.status === undefined || o.status === query.status);
      const items = matching.slice(0, limit);
      const last = items[items.length - 1];
      return { items, next: matching.length > limit && last ? encodeCursor(last.createdAt, last.id) : null };
    },

    async allowanceUse(projectId, agent, connector, operation, since, dayStart) {
      return use(projectId, agent, connector, operation, since, dayStart);
    },
  };
}
