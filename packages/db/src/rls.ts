/**
 * Row-level-security scope for the application's Postgres sessions.
 *
 * Migration 0035 rewrote every tenant policy to apply to all roles (not just
 * the never-assumed `app_vendor`) and FORCEd RLS so the table owner is bound
 * too. The policies read three transaction-local GUCs:
 *
 *   app.rls_context          'system' | 'vendor' | 'user'; anything else
 *                            (including unset) is treated as 'none' and the
 *                            policies deny every row — fail closed.
 *   app.current_dispensary_id  when set, every dispensary-owned row must
 *                            belong to this dispensary, whatever the context.
 *   app.current_user_id      when set, `cart_items` rows must belong to a
 *                            cart owned by this user.
 *
 * Process-wide defaults come from the pool (`createPool({ rlsContext })`,
 * set as a connection startup parameter so every pooled session carries
 * it). Narrower per-request scopes come from `withRlsScope`, which stores
 * the scope in AsyncLocalStorage; the scope-aware postgres client in
 * `client.ts` then runs every statement issued inside that async context in
 * a transaction that starts with `SET LOCAL` for the three GUCs. The scope
 * therefore covers every query on the shared `Database` handle without any
 * repository having to thread a transaction or a dispensary id through.
 *
 * Values are validated here and only then interpolated into `SET LOCAL`
 * (which does not accept bind parameters); the context kind is a closed
 * union and ids must be canonical UUIDs, so no caller-controlled text ever
 * reaches the SQL.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DomainError, type ErrorDetails } from '@dankdash/types';

export const RLS_CONTEXT_GUC = 'app.rls_context';
export const RLS_DISPENSARY_GUC = 'app.current_dispensary_id';
export const RLS_USER_GUC = 'app.current_user_id';

/**
 * Every table migration 0035 put under FORCEd row-level security. A new
 * tenant table that gets a policy in a later migration is added here too, so
 * the boot-time role check covers it.
 */
export const RLS_ENFORCED_TABLES = [
  'orders',
  'order_items',
  'cart_items',
  'dispensary_listings',
  'dispensary_staff',
  'payouts',
  'payment_transactions',
  'promo_codes',
  'promo_redemptions',
] as const;

/** Context a pool's sessions start in. `none` leaves the GUC unset (deny). */
export type PoolRlsContext = 'system' | 'none';

export type RlsScope =
  /** Trusted server-side work (workers, webhooks, admin, listeners). */
  | { readonly kind: 'system' }
  /** A vendor-portal request acting for exactly one dispensary. */
  | { readonly kind: 'vendor'; readonly dispensaryId: string }
  /** An authenticated customer/driver request; scopes the user's cart. */
  | { readonly kind: 'user'; readonly userId: string };

export class RlsScopeError extends DomainError {
  public readonly code = 'RLS_SCOPE_INVALID';
  public readonly statusCode = 500;

  constructor(message: string, details: ErrorDetails = {}) {
    super(message, details);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function assertUuid(value: string, field: string): string {
  if (!UUID_RE.test(value)) {
    throw new RlsScopeError(`RLS scope ${field} must be a UUID`, { field });
  }
  return value.toLowerCase();
}

function normalize(scope: RlsScope): RlsScope {
  switch (scope.kind) {
    case 'system':
      return { kind: 'system' };
    case 'vendor':
      return { kind: 'vendor', dispensaryId: assertUuid(scope.dispensaryId, 'dispensaryId') };
    case 'user':
      return { kind: 'user', userId: assertUuid(scope.userId, 'userId') };
    default: {
      const unknownKind: unknown = (scope as { kind: unknown }).kind;
      throw new RlsScopeError('unknown RLS scope kind', { kind: String(unknownKind) });
    }
  }
}

const storage = new AsyncLocalStorage<RlsScope>();

/**
 * Run `fn` with `scope` as the active RLS scope and await its result inside
 * that scope. Every query issued through a pool's `db` handle inside `fn`
 * (including from promises it starts) runs under the scope. Awaiting inside
 * matters: Drizzle builders are lazy thenables, so `withRlsScope(s, () =>
 * db.select()...)` only executes when awaited, and that await has to happen
 * while the scope is still active. Nested calls replace the outer scope for
 * their extent.
 */
export async function withRlsScope<T>(scope: RlsScope, fn: () => T | PromiseLike<T>): Promise<T> {
  const normalized = normalize(scope);
  return storage.run(normalized, async () => await fn());
}

/**
 * Synchronous form for framework adapters (e.g. an RxJS interceptor that
 * subscribes inside the scope). `fn` must start all its work before
 * returning; anything it hands back unexecuted runs outside the scope.
 */
export function runInRlsScope<T>(scope: RlsScope, fn: () => T): T {
  return storage.run(normalize(scope), fn);
}

/** The scope active in the current async context, if any. */
export function currentRlsScope(): RlsScope | undefined {
  return storage.getStore();
}

/**
 * `SET LOCAL` statements that install `scope` for the current transaction.
 * Every GUC is written on every call so a scope never inherits a value from
 * the session default or an outer transaction.
 */
export function rlsScopeStatements(scope: RlsScope): string {
  const s = normalize(scope);
  const dispensaryId = s.kind === 'vendor' ? s.dispensaryId : '';
  const userId = s.kind === 'user' ? s.userId : '';
  return [
    `SET LOCAL ${RLS_CONTEXT_GUC} = '${s.kind}'`,
    `SET LOCAL ${RLS_DISPENSARY_GUC} = '${dispensaryId}'`,
    `SET LOCAL ${RLS_USER_GUC} = '${userId}'`,
  ].join('; ');
}
