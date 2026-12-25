/**
 * The site's root secrets as the environment gives them: ENID_RECORDS_KEY, and the retired ones in
 * ENID_RECORDS_OLD_KEYS (comma-separated). Read here for all that uses them: the keys that seal
 * records (app.ts) and the site's own key (site-keys.ts). @enidjs/server's decodeKey decodes them.
 */
export function recordsSecrets(vars: Record<string, string | undefined>): { current: string | null; old: string[] } {
  return {
    current: vars.ENID_RECORDS_KEY?.trim() || null,
    old: (vars.ENID_RECORDS_OLD_KEYS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
