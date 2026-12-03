// @vitest-environment node
import { encode, type JWT } from '@auth/core/jwt';
import { describe, expect, it, vi } from 'vitest';
import { isSessionUsable, readSessionTokenFromHeaders } from '../auth/session-token.js';
import { contextFromToken } from './server-client.js';

const SECRET = 's'.repeat(40);

function token(overrides: Partial<JWT> = {}): JWT {
  return {
    userId: 'u-1',
    email: 'a@b.test',
    name: 'A B',
    role: 'manager',
    mfaEnabled: true,
    kycVerified: true,
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    accessTokenExpiresAt: '2099-01-01T00:00:00Z',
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

describe('isSessionUsable (L-8)', () => {
  it('accepts a fully authenticated session', () => {
    expect(isSessionUsable(token())).toBe(true);
  });

  it.each([
    ['dead refresh token', { error: 'RefreshAccessTokenError' as const }],
    ['MFA enrollment outstanding', { mfaRequired: true }],
    ['only pending invites', { inviteAcceptanceRequired: true }],
    ['no access token', { accessToken: '' }],
  ])('rejects a session with %s for full API access', (_label, overrides) => {
    expect(isSessionUsable(token(overrides))).toBe(false);
  });

  it('admits pending states only through their own gates', () => {
    expect(isSessionUsable(token({ mfaRequired: true }), 'mfa-enrollment')).toBe(true);
    expect(isSessionUsable(token(), 'mfa-enrollment')).toBe(false);
    expect(isSessionUsable(token({ inviteAcceptanceRequired: true }), 'invite-acceptance')).toBe(
      true,
    );
    expect(
      isSessionUsable(
        token({ inviteAcceptanceRequired: true, mfaRequired: true }),
        'invite-acceptance',
      ),
    ).toBe(false);
    expect(isSessionUsable(token({ error: 'RefreshAccessTokenError' }), 'mfa-enrollment')).toBe(
      false,
    );
  });
});

describe('contextFromToken', () => {
  it('builds a client with the access token and dispensary header but no refresh token', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 401 }));
    const ctx = contextFromToken(
      token(),
      'https://api.test',
      'full',
      fetchImpl as unknown as typeof fetch,
    );
    expect(ctx?.dispensary).toEqual({ id: 'd-1', name: 'North Loop', staffRole: 'manager' });
    expect(ctx).not.toHaveProperty('accessToken');
    await expect(ctx?.client.request('/v1/vendor/orders')).rejects.toMatchObject({ status: 401 });
    // A 401 does not trigger a refresh: middleware owns rotation.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init[1].headers as Record<string, string>)['X-Dispensary-Id']).toBe('d-1');
  });

  it('returns null for an MFA-pending session', () => {
    expect(contextFromToken(token({ mfaRequired: true }), 'https://api.test')).toBeNull();
  });
});

describe('readSessionTokenFromHeaders', () => {
  it('decodes the secure session cookie with the matching salt', async () => {
    const name = '__Secure-authjs.session-token';
    const jwe = await encode({ token: token(), secret: SECRET, salt: name });
    const decoded = await readSessionTokenFromHeaders(
      new Headers({ cookie: `other=1; ${name}=${jwe}` }),
      SECRET,
    );
    expect(decoded?.accessToken).toBe('access-1');
  });

  it('decodes the dev (non-secure) cookie', async () => {
    const name = 'authjs.session-token';
    const jwe = await encode({ token: token(), secret: SECRET, salt: name });
    const decoded = await readSessionTokenFromHeaders(
      new Headers({ cookie: `${name}=${jwe}` }),
      SECRET,
    );
    expect(decoded?.userId).toBe('u-1');
  });

  it('returns null for a tampered or missing cookie', async () => {
    expect(await readSessionTokenFromHeaders(new Headers(), SECRET)).toBeNull();
    expect(
      await readSessionTokenFromHeaders(
        new Headers({ cookie: 'authjs.session-token=garbage' }),
        SECRET,
      ),
    ).toBeNull();
  });
});
