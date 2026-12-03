import { currentRlsScope, type RlsScope } from '@dankdash/db';
import { type CallHandler, type ExecutionContext } from '@nestjs/common';
import { defer, firstValueFrom, type Observable } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { VENDOR_CONTEXT_REQUEST_KEY } from '../../modules/listings/vendor/vendor-context.types.js';
import { DbRlsScopeInterceptor, resolveRequestRlsScope } from './db-rls-scope.interceptor.js';

const DISPENSARY = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';

function httpContext(req: object, type: 'http' | 'rpc' = 'http'): ExecutionContext {
  return {
    getType: () => type,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

/** A handler that, like a Nest route, does async work and reports the scope it saw. */
const observingHandler: CallHandler = {
  handle: (): Observable<unknown> =>
    defer(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentRlsScope();
    }),
};

async function scopeSeenBy(req: object, type: 'http' | 'rpc' = 'http'): Promise<unknown> {
  const out = new DbRlsScopeInterceptor().intercept(httpContext(req, type), observingHandler);
  return firstValueFrom(out);
}

describe('resolveRequestRlsScope', () => {
  it('scopes a vendor request to its dispensary, ahead of the user', () => {
    const req = {
      user: { userId: USER, sessionId: 's', role: 'owner' },
      [VENDOR_CONTEXT_REQUEST_KEY]: {
        dispensaryId: DISPENSARY,
        userId: USER,
        staffRole: 'owner',
        staffMemberId: 'm',
      },
    };
    expect(resolveRequestRlsScope(req as never)).toEqual<RlsScope>({
      kind: 'vendor',
      dispensaryId: DISPENSARY,
    });
  });

  it.each(['customer', 'driver', 'budtender', 'manager', 'owner'] as const)(
    'scopes a %s outside vendor routes to their own cart',
    (role) => {
      expect(
        resolveRequestRlsScope({ user: { userId: USER, sessionId: 's', role } } as never),
      ).toEqual<RlsScope>({ kind: 'user', userId: USER });
    },
  );

  it.each(['admin', 'superadmin'] as const)('does not narrow a %s', (role) => {
    expect(
      resolveRequestRlsScope({ user: { userId: USER, sessionId: 's', role } } as never),
    ).toBeUndefined();
  });

  it('does not narrow an unauthenticated request', () => {
    expect(resolveRequestRlsScope({})).toBeUndefined();
  });
});

describe('DbRlsScopeInterceptor', () => {
  it('runs the handler, including its async continuations, inside the vendor scope', async () => {
    const req = {
      [VENDOR_CONTEXT_REQUEST_KEY]: {
        dispensaryId: DISPENSARY,
        userId: USER,
        staffRole: 'owner',
        staffMemberId: 'm',
      },
    };
    await expect(scopeSeenBy(req)).resolves.toEqual({ kind: 'vendor', dispensaryId: DISPENSARY });
    expect(currentRlsScope()).toBeUndefined();
  });

  it('runs a customer handler inside the user scope', async () => {
    await expect(
      scopeSeenBy({ user: { userId: USER, sessionId: 's', role: 'customer' } }),
    ).resolves.toEqual({ kind: 'user', userId: USER });
  });

  it('leaves unauthenticated and non-HTTP work on the pool default', async () => {
    await expect(scopeSeenBy({})).resolves.toBeUndefined();
    await expect(
      scopeSeenBy({ user: { userId: USER, sessionId: 's', role: 'customer' } }, 'rpc'),
    ).resolves.toBeUndefined();
  });
});
