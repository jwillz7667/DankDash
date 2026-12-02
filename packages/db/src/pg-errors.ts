/**
 * Postgres error classification that survives Drizzle's error wrapping.
 *
 * Drizzle 0.4x wraps driver errors in `DrizzleQueryError`, putting the
 * postgres-js error (with its SQLSTATE `code` and `constraint_name`) on
 * `cause`. Checking only the top-level `code` silently misses every
 * wrapped violation, so this walks the `cause` chain.
 */

interface PgErrorLike {
  readonly code?: unknown;
  readonly constraint_name?: unknown;
  readonly constraint?: unknown;
  readonly cause?: unknown;
}

const MAX_CAUSE_DEPTH = 5;

function findPgError(err: unknown, sqlState: string): PgErrorLike | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    const candidate = current as PgErrorLike;
    if (candidate.code === sqlState) return candidate;
    current = candidate.cause;
  }
  return null;
}

/**
 * True when `err` (or an error in its `cause` chain) is a unique violation
 * (SQLSTATE 23505). With `constraint`, the violated constraint or index
 * name must match too.
 */
export function isPgUniqueViolation(err: unknown, constraint?: string): boolean {
  const pgErr = findPgError(err, '23505');
  if (pgErr === null) return false;
  if (constraint === undefined) return true;
  return pgErr.constraint_name === constraint || pgErr.constraint === constraint;
}
