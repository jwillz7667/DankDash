/**
 * Postgres error classification shared by repositories and services.
 *
 * drizzle-orm (>= 0.44) wraps driver errors in `DrizzleQueryError`, with the
 * postgres-js `PostgresError` on `.cause`. Callers that need to branch on a
 * SQLSTATE therefore have to look through the wrapper. This helper walks the
 * `cause` chain (bounded, so a cyclic chain cannot spin) and returns the first
 * object that carries a string `code`.
 */

/** SQLSTATE for `unique_violation`. */
export const PG_UNIQUE_VIOLATION = '23505';

export interface PgErrorFields {
  readonly code: string;
  readonly constraintName: string | null;
}

const MAX_CAUSE_DEPTH = 5;

export function pgErrorFields(err: unknown): PgErrorFields | null {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return null;
    const record = current as { code?: unknown; constraint_name?: unknown; cause?: unknown };
    if (typeof record.code === 'string') {
      return {
        code: record.code,
        constraintName: typeof record.constraint_name === 'string' ? record.constraint_name : null,
      };
    }
    current = record.cause;
  }
  return null;
}

/**
 * True when `err` is a unique violation. With `constraint`, additionally
 * requires the violated constraint (or unique index) to have that name.
 */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const fields = pgErrorFields(err);
  if (fields?.code !== PG_UNIQUE_VIOLATION) return false;
  return constraint === undefined || fields.constraintName === constraint;
}
