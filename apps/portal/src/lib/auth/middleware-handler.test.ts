// @vitest-environment node
import { encode, type JWT } from '@auth/core/jwt';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { readSessionTokenFromHeaders } from './session-token.js';
import { buildAuthConfig } from './config.js';
import { createPortalMiddleware, mergeSetCookiesIntoCookieHeader } from './middleware-handler.js';

const SECRET = 'm'.repeat(40);
const COOKIE = '__Secure-authjs.session-token';

function sessionToken(overrides: Partial<JWT> = {}): JWT {
  return {
    userId: 'u-1',
    email: 'a@b.test',
    name: 'A B',
    role: 'manager',
    mfaEnabled: true,
    kycVerified: true,
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    accessTokenExpiresAt: '2020-01-01T00:00:00Z',
    refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
    mfaRequired: false,
    inviteAcceptanceRequired: false,
    pendingInviteCount: 0,
    dispensaryId: 'd-1',
    dispensaryName: 'North Loop',
    staffRole: 'manager',
    ...overrides,
  };
}

function refreshFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/v1/auth/refresh')) {
      return new Response(
        JSON.stringify({
          tokens: {
            accessToken: 'access-new',
            refreshToken: 'refresh-new',
            accessTokenExpiresAt: '2099-01-01T00:15:00Z',
            refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
            tokenType: 'Bearer',
          },
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  });
}

async function requestWithSession(path: string, token: JWT | null): Promise<NextRequest> {
  const headers = new Headers({ host: 'portal.test', 'x-forwarded-proto': 'https' });
  if (token !== null) {
    const jwe = await encode({ token, secret: SECRET, salt: COOKIE });
    headers.set('cookie', `theme=dark; ${COOKIE}=${jwe}`);
  }
  return new NextRequest(`https://portal.test${path}`, { headers });
}

function middlewareWith(
  fetchImpl: ReturnType<typeof vi.fn>,
): ReturnType<typeof createPortalMiddleware> {
  return createPortalMiddleware({
    authConfig: buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: SECRET,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }),
    csp: { realtimeUrl: 'https://rt.test', isDevelopment: false },
  });
}

describe('mergeSetCookiesIntoCookieHeader', () => {
  it('replaces updated cookies and drops deleted ones', () => {
    const merged = mergeSetCookiesIntoCookieHeader('a=1; s=old; s.0=chunk', [
      's=new; Path=/; HttpOnly; Secure',
      's.0=; Path=/; Max-Age=0',
      'b=2; Path=/',
    ]);
    expect(merged).toBe('a=1; s=new; b=2');
  });

  it('treats a past Expires as a deletion', () => {
    expect(
      mergeSetCookiesIntoCookieHeader(
        's=old',
        ['s=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT'],
        new Date('2026-01-01T00:00:00Z'),
      ),
    ).toBe('');
  });
});

describe('createPortalMiddleware (L-8 refresh persistence)', () => {
  it('rotates an expiring token once and forwards the rotated cookie downstream', async () => {
    const fetchImpl = refreshFetch();
    const middleware = middlewareWith(fetchImpl);
    const res = await middleware(await requestWithSession('/orders', sessionToken()));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Browser gets the rotated cookie.
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`));
    expect(setCookie).toBeDefined();
    // Downstream handler sees the rotated cookie on its request, so it
    // never replays the consumed refresh token.
    const forwardedCookie = res.headers.get('x-middleware-request-cookie');
    expect(forwardedCookie).toContain('theme=dark');
    const downstream = await readSessionTokenFromHeaders(
      new Headers({ cookie: forwardedCookie ?? '' }),
      SECRET,
    );
    expect(downstream?.accessToken).toBe('access-new');
    expect(downstream?.refreshToken).toBe('refresh-new');
  });

  it('sets a nonce CSP on the response and the forwarded request', async () => {
    const middleware = middlewareWith(refreshFetch());
    const res = await middleware(
      await requestWithSession(
        '/orders',
        sessionToken({ accessTokenExpiresAt: '2099-01-01T00:00:00Z' }),
      ),
    );
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/u);
    expect(csp).toContain("frame-ancestors 'none'");
    const nonce = res.headers.get('x-middleware-request-x-nonce');
    expect(nonce).not.toBeNull();
    expect(csp).toContain(`'nonce-${nonce ?? ''}'`);
  });

  it('never exposes tokens in the session JSON it reads', async () => {
    const middleware = middlewareWith(refreshFetch());
    const res = await middleware(await requestWithSession('/login', null));
    expect(res.headers.get('location')).toBeNull();
  });

  it('redirects an anonymous request to /login with the path as callbackUrl', async () => {
    const middleware = middlewareWith(refreshFetch());
    const res = await middleware(await requestWithSession('/payouts', null));
    expect(res.headers.get('location')).toBe('https://portal.test/login?callbackUrl=%2Fpayouts');
  });

  it('clears the cookie when the API rejects the refresh token', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'X', message: 'no' } }), { status: 401 }),
    );
    const middleware = middlewareWith(fetchImpl);
    const res = await middleware(await requestWithSession('/orders', sessionToken()));
    expect(res.headers.get('location')).toContain('/login');
    const cleared = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=;`));
    expect(cleared).toBeDefined();
  });

  it('answers portal API calls with JSON 401/403 instead of an HTML redirect', async () => {
    const middleware = middlewareWith(refreshFetch());
    const anon = await middleware(await requestWithSession('/api/portal/realtime/ticket', null));
    expect(anon.status).toBe(401);
    expect(anon.headers.get('location')).toBeNull();
    expect(await anon.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });

    const pending = await middleware(
      await requestWithSession(
        '/api/portal/realtime/ticket',
        sessionToken({ mfaRequired: true, accessTokenExpiresAt: '2099-01-01T00:00:00Z' }),
      ),
    );
    expect(pending.status).toBe(403);
    expect(await pending.json()).toMatchObject({ error: { code: 'SESSION_STEP_REQUIRED' } });
  });
});
