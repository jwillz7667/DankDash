import { describe, expect, it, vi } from 'vitest';
import type {
  DispensaryMembership,
  DispensaryMembershipsResponse,
  LoginMfaRequiredResponse,
  LoginSuccessResponse,
  UserRole,
} from '../api/types.js';
import { buildAuthConfig, MfaRequiredError, resolveSafeRedirect } from './config.js';

interface CapturedFetchCall {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

type AuthorizeFn = (credentials: Record<string, unknown>, request: Request) => Promise<unknown>;

function getAuthorize(config: ReturnType<typeof buildAuthConfig>): AuthorizeFn {
  // @auth/core's `Credentials(...)` factory wraps the caller-supplied config —
  // it sets `provider.authorize = () => null` and stashes the original on
  // `provider.options.authorize`. The runtime invokes the wrapped one through
  // its own pipeline; tests reach in and pull the underlying function out so
  // they don't have to spin up a real Auth.js request to exercise it.
  const providers = config.providers;
  if (!providers || providers.length === 0) {
    throw new Error('no providers');
  }
  const provider = providers[0] as unknown as {
    options?: { authorize?: AuthorizeFn };
    authorize?: AuthorizeFn;
  };
  const fn = provider.options?.authorize ?? provider.authorize;
  if (typeof fn !== 'function') {
    throw new Error('authorize not found on provider');
  }
  return fn;
}

function buildSuccessResponse(role: UserRole, mfaEnabled = false): LoginSuccessResponse {
  return {
    status: 'authenticated',
    user: {
      id: 'u-1',
      email: 'avery@dankdash.com',
      phone: null,
      firstName: 'Avery',
      lastName: 'Stone',
      role,
      status: 'active',
      kycVerified: true,
      mfaEnabled,
      createdAt: '2026-05-01T00:00:00Z',
    },
    tokens: {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      accessTokenExpiresAt: '2026-05-19T13:00:00Z',
      refreshTokenExpiresAt: '2026-06-02T13:00:00Z',
      tokenType: 'Bearer',
    },
  };
}

function buildMembership(overrides: Partial<DispensaryMembership> = {}): DispensaryMembership {
  return {
    id: '01935f3d-0000-7000-8000-0000000000d1',
    displayName: 'North Loop',
    staffRole: 'manager',
    acceptedAt: '2026-04-02T00:00:00.000+00:00',
    joinedAt: '2026-04-02T00:00:00.000+00:00',
    ...overrides,
  };
}

/**
 * URL-keyed fetch mock — matches by suffix so callers can write
 * `'/v1/auth/login'` regardless of the configured `apiBaseUrl`. Falls
 * back to the catch-all `default` route when no path matches, or throws
 * if none is configured. Captures every call into the supplied buffer
 * so tests can assert ordering and headers.
 */
function mockFetchByPath(
  routes: Record<string, () => Response>,
  captured: CapturedFetchCall[],
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers: Record<string, string> = {};
    const raw = init?.headers;
    if (raw instanceof Headers) {
      raw.forEach((value, key) => {
        headers[key] = value;
      });
    } else if (raw) {
      Object.assign(headers, raw as Record<string, string>);
    }
    captured.push({
      url,
      method: init?.method ?? 'GET',
      body: init?.body !== undefined ? JSON.parse(init.body as string) : undefined,
      headers,
    });
    for (const [path, fn] of Object.entries(routes)) {
      if (path === 'default') continue;
      if (url.endsWith(path)) return fn();
    }
    const fallback = routes['default'];
    if (fallback !== undefined) return fallback();
    throw new Error(`unexpected fetch to ${url}`);
  }) as unknown as typeof fetch;
}

function membershipsResponse(
  ...memberships: readonly DispensaryMembership[]
): DispensaryMembershipsResponse {
  return { memberships };
}

/**
 * Minimal JWT-callback token fixture. `accessTokenExpiresAt` defaults to
 * the past so the refresh path triggers; tests that exercise the
 * still-fresh path override it.
 */
function buildJwtToken(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    userId: 'u-1',
    email: 'avery@dankdash.com',
    name: 'Avery Stone',
    role: 'manager',
    mfaEnabled: true,
    kycVerified: true,
    accessToken: 'access-stale',
    refreshToken: 'refresh-1',
    accessTokenExpiresAt: '2020-01-01T00:00:00Z',
    refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
    mfaRequired: false,
    dispensaryId: null,
    dispensaryName: null,
    staffRole: null,
    ...overrides,
  };
}

/**
 * Invokes the config's `jwt` callback the way Auth.js does on a regular
 * authenticated request (no sign-in trigger, no user). The callback's
 * parameter type is wider than what tests need, so the call site casts.
 */
async function callJwt(
  config: ReturnType<typeof buildAuthConfig>,
  token: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const jwt = config.callbacks?.jwt;
  if (jwt === undefined) throw new Error('jwt callback not configured');
  const result = await (
    jwt as unknown as (args: { token: Record<string, unknown> }) => Promise<unknown>
  )({ token });
  return result as Record<string, unknown>;
}

describe('buildAuthConfig', () => {
  it('authorize() returns the portal-shaped user on a successful sign-in', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('manager', true)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(JSON.stringify(membershipsResponse(buildMembership())), { status: 200 }),
      },
      captured,
    );

    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });

    const authorize = getAuthorize(config);
    const result = await authorize(
      { mode: 'password', email: 'avery@dankdash.com', password: 'super' },
      new Request('https://portal.test/login'),
    );

    expect(result).toMatchObject({
      id: 'u-1',
      email: 'avery@dankdash.com',
      role: 'manager',
      mfaEnabled: true,
      // manager + mfaEnabled=true → no further MFA needed
      mfaRequired: false,
      accessToken: 'access-1',
    });
    expect(captured[0]?.url).toBe('https://api.test/v1/auth/login');
    expect(captured[0]?.method).toBe('POST');
    expect(captured[0]?.body).toEqual({ email: 'avery@dankdash.com', password: 'super' });
  });

  it('authorize() flags mfaRequired for manager roles without MFA enrolled', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(buildSuccessResponse('owner', false)), { status: 200 }),
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as { readonly mfaRequired: boolean; readonly role: string };

    expect(result.role).toBe('owner');
    expect(result.mfaRequired).toBe(true);
  });

  it('authorize() throws MfaRequiredError on a mfa_required response (first leg of two-step)', async () => {
    const mfaResponse: LoginMfaRequiredResponse = {
      status: 'mfa_required',
      challengeId: 'ch-1',
      challengeExpiresAt: '2026-05-19T12:05:00Z',
    };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(mfaResponse), { status: 200 }));
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(
      getAuthorize(config)(
        { mode: 'password', email: 'a@x.com', password: 'p' },
        new Request('https://portal.test/login'),
      ),
    ).rejects.toBeInstanceOf(MfaRequiredError);

    // The error's `code` is what reaches the client — it's the only
    // way the login form can tell "needs MFA" apart from "wrong pw".
    try {
      await getAuthorize(config)(
        { mode: 'password', email: 'a@x.com', password: 'p' },
        new Request('https://portal.test/login'),
      );
      expect.fail('expected MfaRequiredError');
    } catch (err) {
      expect((err as MfaRequiredError).code).toBe('mfa_required');
    }
  });

  it('authorize() returns null when the API rejects (no leaking of which field was wrong)', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'INVALID_CREDENTIALS',
              message: 'no such account',
              details: {},
            },
          }),
          { status: 401 },
        ),
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    );
    expect(result).toBeNull();
  });

  it('authorize() rejects a non-portal role with no staff memberships (C-6)', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('customer', false)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(JSON.stringify(membershipsResponse()), { status: 200 }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    );
    expect(result).toBeNull();
  });

  it('authorize() admits an invited customer and flags invite acceptance (C-6)', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('customer', false)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(JSON.stringify(membershipsResponse(buildMembership({ acceptedAt: null }))), {
            status: 200,
          }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as Record<string, unknown> | null;
    expect(result).toMatchObject({
      role: 'customer',
      mfaRequired: false,
      inviteAcceptanceRequired: true,
      pendingInviteCount: 1,
      dispensaryId: null,
      staffRole: null,
    });
  });

  it('authorize() rejects a non-portal role when memberships cannot be loaded', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('customer', false)), { status: 200 }),
        '/v1/me/dispensaries': () => new Response('{}', { status: 503 }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    );
    expect(result).toBeNull();
  });

  it('authorize() trusts the API mfaEnrollmentRequired flag (C-5)', async () => {
    const captured: CapturedFetchCall[] = [];
    const login = { ...buildSuccessResponse('budtender', false), mfaEnrollmentRequired: true };
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () => new Response(JSON.stringify(login), { status: 200 }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as Record<string, unknown> | null;
    expect(result).toMatchObject({ mfaRequired: true, dispensaryId: null });
    // Memberships are resolved after enrollment, not with an amr=pwd token.
    expect(captured.map((c) => c.url)).toEqual(['https://api.test/v1/auth/login']);
  });

  it('authorize() flags mfaRequired for a driver holding an accepted manager seat (H-15/C-5)', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        // An older API without the membership-aware flag: the portal still
        // derives it from the memberships.
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('driver', false)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(JSON.stringify(membershipsResponse(buildMembership())), { status: 200 }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as Record<string, unknown> | null;
    expect(result).toMatchObject({ role: 'driver', mfaRequired: true });
  });

  it('authorize() does not require MFA for a driver with only a budtender seat or a pending manager invite', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('driver', false)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(
            JSON.stringify(
              membershipsResponse(
                buildMembership({ staffRole: 'budtender' }),
                buildMembership({ id: 'd-2', staffRole: 'owner', acceptedAt: null }),
              ),
            ),
            { status: 200 },
          ),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as Record<string, unknown> | null;
    expect(result).toMatchObject({ role: 'driver', mfaRequired: false, staffRole: 'budtender' });
  });

  it('authorize() returns null on malformed credential input', async () => {
    const fetchImpl = vi.fn();
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const result = await getAuthorize(config)(
      { mode: 'password', email: '', password: '' },
      new Request('https://portal.test/login'),
    );
    expect(result).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('authorize() persists the first accepted dispensary membership on the user object', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('manager', true)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(
            JSON.stringify(
              membershipsResponse(
                buildMembership({
                  id: '01935f3d-0000-7000-8000-0000000000d1',
                  displayName: 'North Loop',
                  staffRole: 'manager',
                }),
                buildMembership({
                  id: '01935f3d-0000-7000-8000-0000000000d2',
                  displayName: 'Uptown',
                  staffRole: 'budtender',
                }),
              ),
            ),
            { status: 200 },
          ),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });

    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as {
      readonly dispensaryId: string | null;
      readonly dispensaryName: string | null;
      readonly staffRole: string | null;
    };

    expect(result.dispensaryId).toBe('01935f3d-0000-7000-8000-0000000000d1');
    expect(result.dispensaryName).toBe('North Loop');
    expect(result.staffRole).toBe('manager');
    // Login first, then dispensaries — with the bearer token from login.
    expect(captured.map((c) => c.url)).toEqual([
      'https://api.test/v1/auth/login',
      'https://api.test/v1/me/dispensaries',
    ]);
    expect(captured[1]?.headers['Authorization']).toBe('Bearer access-1');
  });

  it('authorize() leaves dispensary fields null when the user has no memberships', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('admin', true)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(JSON.stringify(membershipsResponse()), { status: 200 }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as { readonly dispensaryId: unknown; readonly staffRole: unknown };

    expect(result.dispensaryId).toBeNull();
    expect(result.staffRole).toBeNull();
  });

  it('authorize() skips pending invites (acceptedAt = null) when picking the active dispensary', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('manager', true)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(
            JSON.stringify(
              membershipsResponse(
                buildMembership({
                  id: '01935f3d-0000-7000-8000-0000000000d1',
                  displayName: 'Pending Invite Store',
                  acceptedAt: null,
                }),
                buildMembership({
                  id: '01935f3d-0000-7000-8000-0000000000d2',
                  displayName: 'Accepted Store',
                }),
              ),
            ),
            { status: 200 },
          ),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as { readonly dispensaryId: string | null; readonly dispensaryName: string | null };

    expect(result.dispensaryName).toBe('Accepted Store');
    expect(result.dispensaryId).toBe('01935f3d-0000-7000-8000-0000000000d2');
  });

  it('authorize() fails open when the dispensaries fetch errors (5xx)', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('manager', true)), { status: 200 }),
        '/v1/me/dispensaries': () =>
          new Response(
            JSON.stringify({
              error: { code: 'INTERNAL', message: 'oops', details: {} },
            }),
            { status: 500 },
          ),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as { readonly id: string; readonly dispensaryId: string | null };

    // Sign-in still succeeds — dashboard renders a "no context" state.
    expect(result.id).toBe('u-1');
    expect(result.dispensaryId).toBeNull();
  });

  it('authorize() does NOT fetch dispensaries when MFA is still pending (saves the round trip)', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        // owner + mfaEnabled=false → mfaRequired=true, dispensaries fetch is
        // skipped until the second factor lands. /two-factor will re-sign-in
        // after the TOTP verifies, at which point mfaEnabled=true and the
        // fetch happens.
        '/v1/auth/login': () =>
          new Response(JSON.stringify(buildSuccessResponse('owner', false)), { status: 200 }),
        '/v1/me/dispensaries': () => {
          throw new Error('dispensaries should not be fetched while MFA is pending');
        },
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const result = (await getAuthorize(config)(
      { mode: 'password', email: 'a@x.com', password: 'p' },
      new Request('https://portal.test/login'),
    )) as { readonly mfaRequired: boolean; readonly dispensaryId: unknown };

    expect(result.mfaRequired).toBe(true);
    expect(result.dispensaryId).toBeNull();
    expect(captured.map((c) => c.url)).toEqual(['https://api.test/v1/auth/login']);
  });

  it('jwt callback refreshes an expiring access token and rotates the pair', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/refresh': () =>
          new Response(
            JSON.stringify({
              tokens: {
                accessToken: 'access-2',
                refreshToken: 'refresh-2',
                accessTokenExpiresAt: '2099-01-01T00:15:00Z',
                refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
                tokenType: 'Bearer',
              },
            }),
            { status: 200 },
          ),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });

    const token = buildJwtToken({ refreshToken: 'refresh-rotate' });
    const result = await callJwt(config, token);

    expect(result.accessToken).toBe('access-2');
    expect(result.refreshToken).toBe('refresh-2');
    expect(result.error).toBeUndefined();
    expect(captured.map((c) => c.url)).toEqual(['https://api.test/v1/auth/refresh']);
  });

  it('jwt callback marks the session dead on a 401 rejection and never retries it', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/refresh': () =>
          new Response(
            JSON.stringify({
              error: {
                code: 'TOKEN_REVOKED',
                message: 'refresh token has been revoked',
                details: {},
              },
            }),
            { status: 401 },
          ),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });

    const token = buildJwtToken({ refreshToken: 'refresh-revoked' });
    const afterFirst = await callJwt(config, token);
    expect(afterFirst.error).toBe('RefreshAccessTokenError');
    expect(captured).toHaveLength(1);

    // Every later request with the errored session must short-circuit —
    // this is the bug that hammered /v1/auth/refresh into its rate limit.
    const afterSecond = await callJwt(config, afterFirst);
    expect(afterSecond.error).toBe('RefreshAccessTokenError');
    expect(captured).toHaveLength(1);
  });

  it('jwt callback treats network failures and 5xx/429 as transient (no forced logout, retried later)', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      if (calls === 2)
        return new Response(
          JSON.stringify({
            error: { code: 'RATE_LIMIT_EXCEEDED', message: 'slow down', details: {} },
          }),
          { status: 429 },
        );
      return new Response(
        JSON.stringify({ error: { code: 'INTERNAL', message: 'oops', details: {} } }),
        { status: 503 },
      );
    }) as unknown as typeof fetch;
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });

    const token = buildJwtToken({ refreshToken: 'refresh-transient' });
    for (const expectedCalls of [1, 2, 3]) {
      const result = await callJwt(config, token);
      expect(result.error).toBeUndefined();
      expect(result.accessToken).toBe('access-stale');
      expect(calls).toBe(expectedCalls);
    }
  });

  it('jwt callback de-dupes concurrent refreshes into a single rotation', async () => {
    let releaseRefresh: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshCalls = 0;
    const fetchImpl = vi.fn(async () => {
      refreshCalls += 1;
      await gate;
      return new Response(
        JSON.stringify({
          tokens: {
            accessToken: 'access-2',
            refreshToken: 'refresh-2',
            accessTokenExpiresAt: '2099-01-01T00:15:00Z',
            refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
            tokenType: 'Bearer',
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });

    // Two parallel SSR requests decode the same cookie into two distinct
    // token objects carrying the same refresh token — the revocation race.
    const first = callJwt(config, buildJwtToken({ refreshToken: 'refresh-race' }));
    const second = callJwt(config, buildJwtToken({ refreshToken: 'refresh-race' }));
    releaseRefresh?.();
    const [a, b] = await Promise.all([first, second]);

    expect(refreshCalls).toBe(1);
    expect(a.accessToken).toBe('access-2');
    expect(b.accessToken).toBe('access-2');
    expect(a.refreshToken).toBe('refresh-2');
    expect(b.refreshToken).toBe('refresh-2');
  });

  it('jwt callback leaves a token alone while the access token is still fresh', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });

    const token = buildJwtToken({
      refreshToken: 'refresh-fresh',
      accessTokenExpiresAt: '2099-01-01T00:00:00Z',
    });
    const result = await callJwt(config, token);

    expect(result.accessToken).toBe('access-stale');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('exposes JWT session strategy with the project-mandated TTL', () => {
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
    });
    expect(config.session?.strategy).toBe('jwt');
    expect(config.session?.maxAge).toBe(60 * 60 * 24 * 14);
  });

  it('sets the sign-in and error pages to /login', () => {
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
    });
    expect(config.pages?.signIn).toBe('/login');
    expect(config.pages?.error).toBe('/login');
  });
});

describe('resolveSafeRedirect (H-17)', () => {
  const base = 'https://portal.dankdash.test';

  it('keeps same-origin relative paths and absolute URLs', () => {
    expect(resolveSafeRedirect('/orders', base)).toBe(`${base}/orders`);
    expect(resolveSafeRedirect(`${base}/payouts?x=1`, base)).toBe(`${base}/payouts?x=1`);
  });

  it.each(['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)'])(
    'sends %j to the dashboard instead',
    (url) => {
      expect(resolveSafeRedirect(url, base)).toBe(`${base}/dashboard`);
    },
  );
});

async function callJwtUpdate(
  config: ReturnType<typeof buildAuthConfig>,
  token: Record<string, unknown>,
  session: unknown,
): Promise<Record<string, unknown>> {
  const jwt = config.callbacks?.jwt;
  if (jwt === undefined) throw new Error('jwt callback not configured');
  const result = await (
    jwt as unknown as (args: {
      token: Record<string, unknown>;
      trigger: 'update';
      session: unknown;
    }) => Promise<unknown>
  )({ token, trigger: 'update', session });
  return result as Record<string, unknown>;
}

function meResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      id: 'u-1',
      email: 'avery@dankdash.com',
      firstName: 'Avery',
      lastName: 'Stone',
      role: 'manager',
      kycVerified: true,
      mfaEnabled: true,
      ...overrides,
    }),
    { status: 200 },
  );
}

const NEW_TOKENS = {
  accessToken: 'access-otp',
  refreshToken: 'refresh-otp',
  accessTokenExpiresAt: '2099-01-01T00:15:00Z',
  refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
};

describe('session callback (H-18)', () => {
  it('never copies API tokens into the browser-visible session', () => {
    const config = buildAuthConfig({ apiBaseUrl: 'https://api.test', authSecret: 'a'.repeat(32) });
    const sessionCb = config.callbacks?.session as unknown as (args: {
      session: Record<string, unknown>;
      token: Record<string, unknown>;
    }) => Record<string, unknown>;
    const out = sessionCb({ session: { expires: 'x' }, token: buildJwtToken() });
    const json = JSON.stringify(out);
    expect(out).not.toHaveProperty('accessToken');
    expect(out).not.toHaveProperty('refreshToken');
    expect(json).not.toContain('access-stale');
    expect(json).not.toContain('refresh-1');
    expect(out).toMatchObject({ mfaRequired: false, inviteAcceptanceRequired: false });
  });
});

describe('events.signOut (L-8)', () => {
  function signOutWith(fetchImpl: typeof fetch): (m: { token: unknown }) => Promise<void> {
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    return config.events?.signOut as unknown as (m: { token: unknown }) => Promise<void>;
  }

  it('revokes the API refresh token with the access token as bearer', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      { '/v1/auth/logout': () => new Response(null, { status: 204 }) },
      captured,
    );
    await signOutWith(fetchImpl)({
      token: buildJwtToken({
        accessToken: 'access-live',
        accessTokenExpiresAt: '2099-01-01T00:15:00Z',
      }),
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://api.test/v1/auth/logout');
    expect(captured[0]?.method).toBe('POST');
    expect(captured[0]?.headers['Authorization']).toBe('Bearer access-live');
    expect(captured[0]?.body).toEqual({ refreshToken: 'refresh-1' });
  });

  it('refreshes an expired access token first, then logs out with the new pair', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/refresh': () =>
          new Response(
            JSON.stringify({
              tokens: {
                accessToken: 'access-signout',
                refreshToken: 'refresh-signout',
                accessTokenExpiresAt: '2099-01-01T00:15:00Z',
                refreshTokenExpiresAt: '2099-01-15T00:00:00Z',
                tokenType: 'Bearer',
              },
            }),
            { status: 200 },
          ),
        '/v1/auth/logout': () => new Response(null, { status: 204 }),
      },
      captured,
    );
    await signOutWith(fetchImpl)({ token: buildJwtToken({ refreshToken: 'refresh-expired-at' }) });
    expect(captured.map((c) => c.url)).toEqual([
      'https://api.test/v1/auth/refresh',
      'https://api.test/v1/auth/logout',
    ]);
    expect(captured[0]?.body).toEqual({ refreshToken: 'refresh-expired-at' });
    expect(captured[1]?.headers['Authorization']).toBe('Bearer access-signout');
    expect(captured[1]?.body).toEqual({ refreshToken: 'refresh-signout' });
  });

  it('skips the logout call when the API already rejects the refresh token', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/refresh': () =>
          new Response(JSON.stringify({ code: 'INVALID_REFRESH_TOKEN', message: 'revoked' }), {
            status: 401,
          }),
      },
      captured,
    );
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      signOutWith(fetchImpl)({ token: buildJwtToken({ refreshToken: 'refresh-dead' }) }),
    ).resolves.toBeUndefined();
    expect(captured.map((c) => c.url)).toEqual(['https://api.test/v1/auth/refresh']);
    infoSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('logs (does not throw) when revocation fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('network down');
    }) as unknown as typeof fetch;
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const signOut = config.events?.signOut as unknown as (m: { token: unknown }) => Promise<void>;
    await expect(signOut({ token: buildJwtToken() })).resolves.toBeUndefined();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('could not revoke');
    errorSpy.mockRestore();
  });
});

describe('jwt update trigger (C-5 / C-6)', () => {
  it('ignores a browser-forged update that tries to clear mfaRequired', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const token = buildJwtToken({ mfaRequired: true, mfaEnabled: false });
    const out = await callJwtUpdate(config, token, {
      mfaRequired: false,
      user: { mfaEnabled: true },
    });
    expect(out.mfaRequired).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('adopts enrollment tokens once /v1/me confirms the same user', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/me': () => meResponse({ mfaEnabled: true }),
        '/v1/me/dispensaries': () =>
          new Response(JSON.stringify(membershipsResponse(buildMembership())), { status: 200 }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const out = await callJwtUpdate(
      config,
      buildJwtToken({ mfaRequired: true, mfaEnabled: false }),
      { portalUpdate: { kind: 'adopt', tokens: NEW_TOKENS } },
    );
    expect(out).toMatchObject({
      accessToken: 'access-otp',
      refreshToken: 'refresh-otp',
      mfaRequired: false,
      mfaEnabled: true,
      dispensaryId: '01935f3d-0000-7000-8000-0000000000d1',
      staffRole: 'manager',
    });
    expect(captured[0]?.headers['Authorization']).toBe('Bearer access-otp');
  });

  it('refuses tokens that belong to another user', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath({ '/v1/me': () => meResponse({ id: 'u-evil' }) }, captured);
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await callJwtUpdate(config, buildJwtToken({ mfaRequired: true }), {
      portalUpdate: { kind: 'adopt', tokens: NEW_TOKENS },
    });
    errorSpy.mockRestore();
    expect(out.accessToken).toBe('access-stale');
    expect(out.mfaRequired).toBe(true);
  });

  it('reload rotates the refresh token and picks up a promoted role', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/refresh': () =>
          new Response(JSON.stringify({ tokens: { ...NEW_TOKENS, tokenType: 'Bearer' } }), {
            status: 200,
          }),
        // Accepted a manager invite as a customer → promoted, not enrolled.
        '/v1/me': () => meResponse({ role: 'manager', mfaEnabled: false }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const out = await callJwtUpdate(
      config,
      buildJwtToken({
        role: 'customer',
        mfaEnabled: false,
        inviteAcceptanceRequired: true,
        refreshToken: 'refresh-reload',
      }),
      { portalUpdate: { kind: 'reload' } },
    );
    expect(out).toMatchObject({
      role: 'manager',
      mfaRequired: true,
      inviteAcceptanceRequired: false,
      accessToken: 'access-otp',
    });
    expect(captured.map((c) => c.url)).toEqual([
      'https://api.test/v1/auth/refresh',
      'https://api.test/v1/me',
    ]);
  });

  it('reload requires MFA for a driver who accepted a manager invite (H-15/C-5)', async () => {
    const captured: CapturedFetchCall[] = [];
    const fetchImpl = mockFetchByPath(
      {
        '/v1/auth/refresh': () =>
          new Response(JSON.stringify({ tokens: { ...NEW_TOKENS, tokenType: 'Bearer' } }), {
            status: 200,
          }),
        // A driver's global role is never raised by an invite.
        '/v1/me': () => meResponse({ role: 'driver', mfaEnabled: false }),
        '/v1/me/dispensaries': () =>
          new Response(JSON.stringify(membershipsResponse(buildMembership())), { status: 200 }),
      },
      captured,
    );
    const config = buildAuthConfig({
      apiBaseUrl: 'https://api.test',
      authSecret: 'a'.repeat(32),
      fetchImpl,
    });
    const out = await callJwtUpdate(
      config,
      buildJwtToken({
        role: 'driver',
        mfaEnabled: false,
        inviteAcceptanceRequired: true,
        refreshToken: 'refresh-driver',
      }),
      { portalUpdate: { kind: 'reload' } },
    );
    expect(out).toMatchObject({
      role: 'driver',
      mfaRequired: true,
      inviteAcceptanceRequired: false,
      staffRole: 'manager',
    });
  });
});
