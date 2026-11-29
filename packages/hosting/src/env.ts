/**
 * A site's environment (security-critical: secrets).
 *
 * Secrets arrive as references and are resolved through the SecretBroker only inside the function
 * that writes them (AGENTS.md rule 10). The file is Docker's --env-file format, which has no
 * quoting: a newline in a value would add a variable, so a value with a newline, a carriage return,
 * or a NUL is refused, naming the variable and never the value.
 */
import type { SecretBroker } from "@enidjs/core";
import { HostingError } from "./schemas";

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The file's text: one NAME=value line per variable, sorted. Throws without echoing any value. */
export function envFile(vars: Readonly<Record<string, string>>): string {
  const names = Object.keys(vars).sort();
  for (const name of names) {
    if (!NAME.test(name))
      throw new HostingError("invalid_input", `The variable name "${name}" is not allowed. Use uppercase letters, digits, and _.`);
    if (/[\r\n\0]/.test(vars[name] ?? ""))
      throw new HostingError(
        "invalid_input",
        `The value of ${name} holds a newline, carriage return, or NUL, which would break the environment file. Store it on one line (base64 it if it is binary).`,
      );
  }
  return names.map((n) => `${n}=${vars[n]}\n`).join("");
}

/**
 * Resolves every reference, then runs fn with the values. Each value exists only inside fn (the
 * broker's use is nested once per secret), and fn must not return or log them.
 */
export async function resolveSecrets<T>(
  broker: SecretBroker,
  refs: Readonly<Record<string, string>>,
  fn: (values: Record<string, string>) => Promise<T>,
): Promise<T> {
  const entries = Object.entries(refs).sort(([a], [b]) => (a < b ? -1 : 1));
  const step = async (i: number, values: Record<string, string>): Promise<T> => {
    const entry = entries[i];
    if (!entry) return fn(values);
    const [name, ref] = entry;
    return broker.use(ref, async (value) => {
      if (typeof value !== "string" || value.length === 0)
        throw new HostingError("invalid_input", `The secret for ${name} (${ref}) is empty. Store a value for it, then run the step again.`);
      return step(i + 1, { ...values, [name]: value });
    });
  };
  return step(0, {});
}

/** Secrets shorter than this are not searched for in logs: they would hide ordinary text. */
const MIN_REDACT = 6;

/** Replaces every secret value in the lines, as written, URL-encoded, and JSON-escaped, with [secret]. */
export function redact(lines: readonly string[], secrets: Iterable<string>): string[] {
  const forms = new Set<string>();
  for (const s of secrets) {
    if (s.length < MIN_REDACT) continue;
    forms.add(s);
    forms.add(encodeURIComponent(s));
    forms.add(JSON.stringify(s).slice(1, -1));
  }
  // Longest first, so a secret that contains another is replaced whole.
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return lines.map((line) => ordered.reduce((l, f) => l.split(f).join("[secret]"), line));
}
