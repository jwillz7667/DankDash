import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client.js';
import { type ServerApiContext } from '../api/server-client.js';
import { handleMfaConfirm, handleMfaSetup, type MfaEnrollmentDeps } from './mfa-enrollment.js';

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://portal.test${path}`, {
    method: 'POST',
    headers: {
      host: 'portal.test',
      origin: 'https://portal.test',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function ctxWith(fetchImpl: typeof fetch): ServerApiContext {
  return {
    client: new ApiClient({ baseUrl: 'https://api.test', accessToken: 'access-pwd', fetchImpl }),
    user: { id: 'u-1', email: 'm@x.test', role: 'manager' },
    dispensary: null,
  };
}

function deps(
  fetchImpl: typeof fetch,
  overrides: Partial<MfaEnrollmentDeps> = {},
): MfaEnrollmentDeps {
  return {
    buildContext: async () => ctxWith(fetchImpl),
    updateSession: vi.fn(async () => ({ mfaRequired: false })),
    ...overrides,
  };
}

const TOKENS = {
  accessToken: 'access-otp',
  refreshToken: 'refresh-otp',
  accessTokenExpiresAt: '2099-01-01T00:15:00Z',
  refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
  tokenType: 'Bearer',
};

describe('handleMfaSetup', () => {
  it('proxies /v1/auth/mfa/setup with the password and returns the enrollment', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            otpauthUrl: 'otpauth://totp/x?secret=ABC',
            secretBase32: 'JBSWY3DPEHPK3PXP',
            expiresAt: '2026-12-02T12:10:00Z',
          }),
          { status: 200 },
        ),
    );
    const res = await handleMfaSetup(
      post('/api/portal/mfa/setup', { currentPassword: 'pw' }),
      deps(fetchImpl as unknown as typeof fetch),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ secretBase32: 'JBSWY3DPEHPK3PXP' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.test/v1/auth/mfa/setup');
    expect(JSON.parse(String(init.body))).toEqual({ currentPassword: 'pw' });
  });

  it('relays CURRENT_PASSWORD_INVALID', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: 'CURRENT_PASSWORD_INVALID', message: 'no' } }),
          { status: 403 },
        ),
    );
    const res = await handleMfaSetup(
      post('/api/portal/mfa/setup', { currentPassword: 'bad' }),
      deps(fetchImpl as unknown as typeof fetch),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'CURRENT_PASSWORD_INVALID' } });
  });

  it('401s when the session does not owe enrollment', async () => {
    const res = await handleMfaSetup(
      post('/api/portal/mfa/setup', { currentPassword: 'pw' }),
      deps(vi.fn() as unknown as typeof fetch, { buildContext: async () => null }),
    );
    expect(res.status).toBe(401);
  });

  it('refuses cross-origin requests before touching the session', async () => {
    const buildContext = vi.fn();
    const res = await handleMfaSetup(
      post(
        '/api/portal/mfa/setup',
        { currentPassword: 'pw' },
        { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' },
      ),
      deps(vi.fn() as unknown as typeof fetch, { buildContext }),
    );
    expect(res.status).toBe(403);
    expect(buildContext).not.toHaveBeenCalled();
  });

  it('400s on a missing password', async () => {
    const res = await handleMfaSetup(
      post('/api/portal/mfa/setup', {}),
      deps(vi.fn() as unknown as typeof fetch),
    );
    expect(res.status).toBe(400);
  });
});

describe('handleMfaConfirm', () => {
  it('confirms, then adopts the new otp session server-side', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ user: {}, tokens: TOKENS }), { status: 200 }),
    );
    const updateSession = vi.fn(async () => ({ mfaRequired: false }));
    const res = await handleMfaConfirm(
      post('/api/portal/mfa/confirm', { code: '123456' }),
      deps(fetchImpl as unknown as typeof fetch, { updateSession }),
    );
    expect(res.status).toBe(200);
    expect(updateSession).toHaveBeenCalledWith({
      kind: 'adopt',
      tokens: {
        accessToken: 'access-otp',
        refreshToken: 'refresh-otp',
        accessTokenExpiresAt: '2099-01-01T00:15:00Z',
        refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
      },
    });
    // Tokens never go back to the browser.
    expect(JSON.stringify(await res.json())).not.toContain('access-otp');
  });

  it('does not touch the session when the API rejects the code', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'MFA_CODE_INVALID', message: 'no' } }), {
          status: 401,
        }),
    );
    const updateSession = vi.fn();
    const res = await handleMfaConfirm(
      post('/api/portal/mfa/confirm', { code: '000000' }),
      deps(fetchImpl as unknown as typeof fetch, { updateSession }),
    );
    expect(res.status).toBe(401);
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('reports SESSION_UPDATE_FAILED when the adoption does not clear mfaRequired', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ user: {}, tokens: TOKENS }), { status: 200 }),
    );
    const res = await handleMfaConfirm(
      post('/api/portal/mfa/confirm', { code: '123456' }),
      deps(fetchImpl as unknown as typeof fetch, { updateSession: async () => null }),
    );
    errorSpy.mockRestore();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'SESSION_UPDATE_FAILED' } });
  });

  it('400s on a malformed code', async () => {
    const res = await handleMfaConfirm(
      post('/api/portal/mfa/confirm', { code: '12ab56' }),
      deps(vi.fn() as unknown as typeof fetch),
    );
    expect(res.status).toBe(400);
  });
});
