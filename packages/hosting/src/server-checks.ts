/**
 * Checks of the server itself, for the control plane's alerts (launch automation §1): the backup
 * units' state (ops/backup: the nightly backup and the hourly check leave a failed systemd unit
 * when they fail, and nothing else pages), and the timed restore drill (ops/backup/restore-drill),
 * which the control plane runs every Sunday.
 *
 * Read-only on the server, apart from the drill, which restores into a throwaway PostgreSQL and
 * removes what it made. Every value in a command is checked first, like the server driver's.
 */
import { check, type Remote } from "./remote";
import { HostingError, Image, pinnedImage } from "./schemas";

export interface UnitStatus {
  unit: string;
  /** systemd's ActiveState (active, inactive, failed, …), or not-found when the unit is not installed. */
  active: string;
  /** systemd's Result of the last run: success, exit-code, timeout, … */
  result: string;
  /** When the last run of the service ended, or null if it never ran. */
  lastExit: Date | null;
}

export interface DrillResult {
  ok: boolean;
  seconds: number;
  /** The drill's report: its last lines. It prints no secret (restore-drill). */
  output: string;
}

const UNIT = /^[a-z0-9][a-z0-9@._-]{0,100}\.(service|timer)$/;
const PATH = /^\/[A-Za-z0-9._/-]{1,255}$/;
const DATABASE = /^[a-z_][a-z0-9_]{0,62}$/;
// LoadState too: systemctl show reports a unit that is not installed as ActiveState=inactive.
const PROPERTIES = ["Id", "LoadState", "ActiveState", "Result", "ExecMainExitTimestamp"] as const;

/** Parses `systemctl show --timestamp=unix -p ...` for several units: one block per unit. */
export function parseUnits(text: string, units: readonly string[]): UnitStatus[] {
  const blocks = text
    .trim()
    .split(/\n\s*\n/)
    .map(
      (b) =>
        Object.fromEntries(
          b
            .split("\n")
            .filter((l) => l.includes("="))
            .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
        ) as Record<string, string>,
    );
  return units.map((unit) => {
    const b = blocks.find((x) => x.Id === unit);
    if (!b || b.LoadState === "not-found") return { unit, active: "not-found", result: "unknown", lastExit: null };
    const ts = /^@(\d+)$/.exec(b.ExecMainExitTimestamp ?? "");
    return {
      unit,
      active: b.ActiveState || "unknown",
      result: b.Result || "unknown",
      lastExit: ts ? new Date(Number(ts[1]) * 1000) : null,
    };
  });
}

export function serverChecks(remote: Remote) {
  return {
    /** The state of each unit, from systemd. */
    async units(units: readonly string[]): Promise<UnitStatus[]> {
      for (const u of units)
        if (!UNIT.test(u))
          throw new HostingError("invalid_input", `"${u}" is not a systemd unit name. Give one such as enid-backup-nightly.service.`);
      const out = await remote.run({
        argv: ["systemctl", "show", "--timestamp=unix", ...PROPERTIES.map((p) => `--property=${p}`), "--", ...units],
      });
      return parseUnits(check(out, "Reading the backup units").stdout, units);
    },

    /**
     * Runs the restore drill for one site's database, from the newest backups, and times it.
     * `verifyImage` is the site image, pinned by digest, whose `@enidjs/postgres` checks the restored
     * audit chain (ENID_AUDIT_VERIFY=image:…). Without it the drill checks with this repository's
     * code through pnpm, which a server does not have.
     */
    async restoreDrill(o: {
      script: string;
      database: string;
      verifyImage?: string;
      timeoutSeconds?: number;
      now?: () => number;
    }): Promise<DrillResult> {
      if (!PATH.test(o.script) || o.script.split("/").includes(".."))
        throw new HostingError(
          "invalid_input",
          `The drill script "${o.script}" is not an absolute path. Give e.g. /opt/enid/ops/backup/restore-drill.`,
        );
      if (!DATABASE.test(o.database)) throw new HostingError("invalid_input", `"${o.database}" is not a database name.`);
      if (o.verifyImage !== undefined && (!Image.safeParse(o.verifyImage).success || !pinnedImage(o.verifyImage)))
        throw new HostingError(
          "invalid_input",
          `The drill's verify image "${o.verifyImage}" is not an image pinned by digest. Give the sites' image as <name>@sha256:<64 hex digits>.`,
        );
      const seconds = o.timeoutSeconds ?? 4 * 3600;
      const now = o.now ?? Date.now;
      const started = now();
      const env = o.verifyImage ? ["env", `ENID_AUDIT_VERIFY=image:${o.verifyImage}`] : [];
      const r = await remote.run({ argv: [...env, "timeout", String(seconds), o.script, "--db", o.database, "--latest"] });
      const output = `${r.stdout}\n${r.stderr}`.trim().split("\n").slice(-40).join("\n");
      return { ok: r.code === 0, seconds: Math.round((now() - started) / 100) / 10, output };
    },
  };
}
