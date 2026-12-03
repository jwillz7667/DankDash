/**
 * Binds each HTTP request to its row-level-security scope (audit M-2,
 * migration 0035).
 *
 * Guards run before interceptors, so by the time `intercept` fires the
 * request carries the authenticated principal (JwtAuthGuard) and, on vendor
 * routes, the VendorContext (VendorContextGuard). The scope is chosen from
 * those:
 *
 *   - vendor route              → `vendor` scope for that dispensary. Every
 *                                 dispensary-owned row outside it is
 *                                 invisible and unwritable at the DB tier.
 *   - admin / superadmin        → no narrowing (pool default: `system`).
 *   - any other authenticated   → `user` scope: the principal's own cart
 *     principal                   lines only. Orders, payments and payouts
 *                                 are NOT narrowed for customers or drivers;
 *                                 those rest on the app-layer guards alone
 *                                 (pinned by rls.enforcement.test.ts).
 *   - unauthenticated / public  → no narrowing.
 *
 * The handler is subscribed inside `runInRlsScope`, so the scope lives in
 * AsyncLocalStorage for the whole async extent of the request, including
 * event listeners the handler triggers. The scope-aware `DRIZZLE_DB` runs
 * each statement (or each `db.transaction`) in its own transaction that
 * starts with `SET LOCAL` for the scope GUCs. Deliberately NOT one
 * transaction per request: that would move commit points (a refund marked
 * `failed` before a PaymentError would roll back with the error) and make
 * `OrderTransitionedEvent` fire before its order commits. Transaction
 * boundaries stay exactly where the services put them.
 */
import { runInRlsScope, type RlsScope } from '@dankdash/db';
import {
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import {
  VENDOR_CONTEXT_REQUEST_KEY,
  type VendorContext,
} from '../../modules/listings/vendor/vendor-context.types.js';
import type { AuthenticatedUser } from '../../modules/auth/guards/auth-types.js';

interface ScopedRequest {
  readonly user?: AuthenticatedUser;
  readonly [VENDOR_CONTEXT_REQUEST_KEY]?: VendorContext;
}

const UNSCOPED_ROLES: ReadonlySet<string> = new Set(['admin', 'superadmin']);

export function resolveRequestRlsScope(req: ScopedRequest): RlsScope | undefined {
  const vendor = req[VENDOR_CONTEXT_REQUEST_KEY];
  if (vendor !== undefined) {
    return { kind: 'vendor', dispensaryId: vendor.dispensaryId };
  }
  const user = req.user;
  if (user === undefined || UNSCOPED_ROLES.has(user.role)) {
    return undefined;
  }
  return { kind: 'user', userId: user.userId };
}

@Injectable()
export class DbRlsScopeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const scope = resolveRequestRlsScope(context.switchToHttp().getRequest<ScopedRequest>());
    if (scope === undefined) {
      return next.handle();
    }
    return new Observable<unknown>((subscriber) =>
      runInRlsScope(scope, () => next.handle().subscribe(subscriber)),
    );
  }
}
