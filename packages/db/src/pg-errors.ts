/**
 * Postgres error classification that survives Drizzle's error wrapping.
 *
 * Drizzle (>= 0.44) rethrows driver failures as `DrizzleQueryError`, with the
 * postgres-js `PostgresError` (SQLSTATE `code`, `constraint_name`) on
 * `.cause`. Checking only the top-level `code` silently misses every wrapped
 * violation, so these helpers walk the `cause` chain. Callers that map a
 * constraint violation to a domain error (e.g. a duplicate SKU to 409) need
 * the SQLSTATE and constraint name wherever in the chain they sit.
 */

interface PgErrorLike {
  readonly code?: unknown;
  readonly constraint_name?: unknown;
  readonly constraint?: unknown;
  readonly cause?: unknown;
}

const MAX_CAUSE_DEPTH = 5;

/** First error in the cause chain whose `code` equals `sqlState`. */
function findPgErrorWithState(err: unknown, sqlState: string): PgErrorLike | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    const candidate = current as PgErrorLike;
    if (candidate.code === sqlState) return candidate;
    current = candidate.cause;
  }
  return null;
}

/** First error in the cause chain carrying any SQLSTATE-shaped `code`. */
function findPgError(err: unknown): { code: string; constraint: string | null } | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    const candidate = current as PgErrorLike;
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/u.test(candidate.code)) {
      const constraint =
        typeof candidate.constraint_name === 'string'
          ? candidate.constraint_name
          : typeof candidate.constraint === 'string'
            ? candidate.constraint
            : null;
      return { code: candidate.code, constraint };
    }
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
  const pgErr = findPgErrorWithState(err, '23505');
  if (pgErr === null) return false;
  if (constraint === undefined) return true;
  return pgErr.constraint_name === constraint || pgErr.constraint === constraint;
}

/**
 * True when `err` is a unique violation (SQLSTATE 23505) on the named
 * constraint or unique index.
 */
export function isUniqueViolationOn(err: unknown, constraint: string): boolean {
  const pg = findPgError(err);
  return pg?.code === '23505' && pg.constraint === constraint;
}
