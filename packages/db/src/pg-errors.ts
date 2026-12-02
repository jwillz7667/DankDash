/**
 * Postgres error introspection that survives Drizzle's error wrapping.
 *
 * Drizzle (>= 0.44) rethrows driver failures as `DrizzleQueryError`, with the
 * postgres-js `PostgresError` on `.cause`. Callers that map a constraint
 * violation to a domain error (e.g. a duplicate SKU to 409) need the SQLSTATE
 * and constraint name wherever in the cause chain they sit.
 */

const MAX_CAUSE_DEPTH = 5;

/** Walks `err` and its `.cause` chain for an object carrying a SQLSTATE `code`. */
function findPgError(err: unknown): { code: string; constraint: string | null } | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    const candidate = current as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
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
 * True when `err` is a unique violation (SQLSTATE 23505) on the named
 * constraint or unique index.
 */
export function isUniqueViolationOn(err: unknown, constraint: string): boolean {
  const pg = findPgError(err);
  return pg?.code === '23505' && pg.constraint === constraint;
}
