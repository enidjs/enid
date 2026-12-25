/**
 * Autonomy per change class (BUILD_PLAN M4-6; design E10, E11; security-critical).
 *
 * - A change class is `<riskClass>.r<rung>`, plus `.meta` when classify() found the change
 *   lowRisk: `content.r0.meta`, `content.r1`, `structure.r2`. It is computed, never supplied.
 * - Each agent install has one level per class, starting at its manifest's `start`. The level the
 *   policy context gives decide() is the lowest of three: the class's level, the install's level,
 *   and the manifest's `max` (effectiveLevel). decide() itself does not change.
 * - Promotion: an approved change of the agent's own, kept through its watch, adds one to the
 *   class's streak. At 20 the class moves up one level if the caps allow, and the streak restarts.
 * - Demotion: a rollback, or a rejection marked wrong, sets the class to L1 (never raising an L0
 *   class) and the streak to 0. "Not now" changes nothing.
 * - A pinned class never moves. Every move is kept on the row (lastChange) for the digest, and the
 *   caller audits it.
 */
import type { AutonomyLevel, Id } from "./contracts";

export const AUTONOMY_LEVELS: readonly AutonomyLevel[] = ["L0", "L1", "L2", "L3"];
/** Kept approvals in a row that move a class up one level. */
export const PROMOTE_AFTER = 20;

/** What a change class looks like (changeClass in contracts.ts computes one, E10). */
export const CHANGE_CLASS = /^(content|structure|data|logic|code|security)\.r[0-6](\.meta)?$/;

const rank = (l: AutonomyLevel) => AUTONOMY_LEVELS.indexOf(l);
/** The lowest of the levels given (L0 if any is not a level). */
export function lowestLevel(...levels: AutonomyLevel[]): AutonomyLevel {
  const ranks = levels.map(rank);
  return ranks.length && ranks.every((r) => r >= 0) ? (AUTONOMY_LEVELS[Math.min(...ranks)] ?? "L0") : "L0";
}

/** The level decide() gets for an agent's change: never above the install's level or the manifest's max. */
export const effectiveLevel = (classLevel: AutonomyLevel, install: AutonomyLevel, max: AutonomyLevel): AutonomyLevel =>
  lowestLevel(classLevel, install, max);

/** Why a level moved. */
export type LevelWhy = "promoted" | "rolled_back" | "rejected_wrong" | "pinned" | "unpinned";

export interface ClassAutonomy {
  /** The agent install's node id ("agent:copy"). */
  agentNode: string;
  changeClass: string;
  level: AutonomyLevel;
  /** Kept approvals in a row, since the last move. */
  cleanStreak: number;
  pinned: boolean;
  updatedAt: string;
  /** The last move of the level. */
  lastChange: LevelMove | null;
  /** The last moves, oldest first (at most MOVES_KEPT), for the digest: every move, not only the last. */
  moves: LevelMove[];
}

export interface LevelMove {
  from: AutonomyLevel;
  to: AutonomyLevel;
  why: LevelWhy;
  at: string;
}
/** Moves kept on a class's row. */
export const MOVES_KEPT = 20;

export type AutonomyEvent =
  /** A person approved the agent's change in this class, and it was kept through its watch. `cap` is the lower of the install's level and the manifest's max. */
  | { kind: "kept"; start: AutonomyLevel; cap: AutonomyLevel }
  | { kind: "demote"; start: AutonomyLevel; why: "rolled_back" | "rejected_wrong" }
  /** An owner pins the class at a level, or unpins it (null). */
  | { kind: "pin"; start: AutonomyLevel; level: AutonomyLevel | null };

/**
 * The level a class is at. One that never moved (no row, or a row that only counts kept changes) is
 * at `start`, the start of the agent version installed now: an owner who installs a version that
 * starts higher or lower gets that. Once it moved or was pinned, the row says.
 */
export const levelOf = (row: Pick<ClassAutonomy, "level" | "pinned" | "lastChange"> | null, start: AutonomyLevel): AutonomyLevel =>
  row && (row.pinned || row.lastChange) ? row.level : start;

/** One event applied to a class's row (null: the class has no row yet, so it is at `start`). Pure. */
export function applyAutonomy(row: ClassAutonomy | null, agentNode: string, cls: string, ev: AutonomyEvent, at: string): ClassAutonomy {
  const cur: ClassAutonomy = {
    ...(row ?? { agentNode, changeClass: cls, cleanStreak: 0, pinned: false, updatedAt: at, lastChange: null, moves: [] }),
    level: levelOf(row, ev.start),
  };
  const moved = (to: AutonomyLevel, why: LevelWhy, streak: number, pinned = cur.pinned): ClassAutonomy => {
    if (to === cur.level && pinned === cur.pinned) return { ...cur, cleanStreak: streak, updatedAt: at };
    const move: LevelMove = { from: cur.level, to, why, at };
    return {
      ...cur,
      level: to,
      cleanStreak: streak,
      pinned,
      updatedAt: at,
      lastChange: move,
      moves: [...(cur.moves ?? []), move].slice(-MOVES_KEPT),
    };
  };
  switch (ev.kind) {
    case "kept": {
      const streak = cur.cleanStreak + 1;
      if (!cur.pinned && streak >= PROMOTE_AFTER && rank(cur.level) < rank(ev.cap)) {
        return moved(AUTONOMY_LEVELS[rank(cur.level) + 1] as AutonomyLevel, "promoted", 0);
      }
      // At a cap (or pinned), the streak waits at 20, so a raised cap promotes on the next one.
      return { ...cur, cleanStreak: Math.min(streak, PROMOTE_AFTER), updatedAt: at };
    }
    case "demote":
      if (cur.pinned) return { ...cur, cleanStreak: 0, updatedAt: at };
      // Never above what the row says either: a demotion never raises a class.
      return moved(lowestLevel(lowestLevel(cur.level, row?.level ?? cur.level), "L1"), ev.why, 0);
    case "pin":
      return ev.level === null ? moved(cur.level, "unpinned", 0, false) : moved(ev.level, "pinned", 0, true);
  }
}

/** Where class levels are kept: one row per project, agent install, and change class. */
export interface AutonomyStore {
  getClassAutonomy(projectId: Id, agentNode: string, changeClass: string): Promise<ClassAutonomy | null>;
  /** Every class of the project (or of one install), most recently changed first. */
  listClassAutonomy(projectId: Id, agentNode?: string): Promise<ClassAutonomy[]>;
  /**
   * Applies one event atomically (applyAutonomy under a row lock), creating the row at `start` if
   * it is missing. Two concurrent events both apply, one after the other.
   */
  stepClassAutonomy(
    projectId: Id,
    agentNode: string,
    changeClass: string,
    event: AutonomyEvent,
    at: string,
  ): Promise<{ before: ClassAutonomy | null; after: ClassAutonomy }>;
}
