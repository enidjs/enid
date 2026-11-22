/**
 * Statement guard for queries run inside withTenant (BUILD_PLAN M0-5).
 *
 * Tenant isolation is enforced by row-level security in the database, not here. This guard
 * catches mistakes that would let a callback step outside the transaction withTenant set up:
 * ending it early, switching role, or changing the tenant setting. It is a guard against
 * mistakes in trusted code, not a sandbox.
 */

/** Statements that end or reshape the transaction, or change session state such as the role. */
const SESSION_STATEMENT = /^(begin|start|commit|end|rollback|abort|savepoint|release|prepare|set|reset|discard)\b/i;
/** set_config() can change the role or the tenant from inside any statement. */
const SET_CONFIG = /\bset_config\s*\(/i;

function stripLeadingComments(sql: string): string {
  let s = sql;
  for (;;) {
    const next = s
      .replace(/^\s+/, "")
      .replace(/^--[^\n]*(\n|$)/, "")
      .replace(/^\/\*[\s\S]*?\*\//, "");
    if (next === s) return s;
    s = next;
  }
}

export class TenantStatementError extends Error {
  override name = "TenantStatementError";
}

export function assertTenantStatement(sql: string): void {
  const keyword = SESSION_STATEMENT.exec(stripLeadingComments(sql))?.[1];
  if (keyword) {
    throw new TenantStatementError(
      `"${keyword.toUpperCase()}" is not allowed inside withTenant: the transaction, role, and tenant are managed for you. ` +
        `Return from the callback to commit, throw to roll back, and call withTenant again for another tenant.`,
    );
  }
  if (SET_CONFIG.test(sql)) {
    throw new TenantStatementError(
      `set_config() is not allowed inside withTenant: it can change the role or the tenant. ` +
        `withTenant sets the tenant for you; to read it, use enid.current_org().`,
    );
  }
}
