import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client.js';
import { type ServerApiContext } from '../api/server-client.js';
import { acceptInvitation, type AcceptInvitationDeps } from './accept.js';

const DISPENSARY = '01935f3d-0000-7000-8000-0000000000d1';

function ctxWith(fetchImpl: typeof fetch): ServerApiContext {
  return {
    client: new ApiClient({ baseUrl: 'https://api.test', accessToken: 'access-1', fetchImpl }),
    user: { id: 'u-1', email: 'c@x.test', role: 'customer' },
    dispensary: null,
  };
}

function okFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(
    async () =>
      new Response(
        JSON.stringify({ dispensaryId: DISPENSARY, staffRole: 'manager', acceptedAt: 'x' }),
        { status: 200 },
      ),
  );
}

function deps(
  fetchImpl: ReturnType<typeof vi.fn>,
  overrides: Partial<AcceptInvitationDeps> = {},
): AcceptInvitationDeps {
  return {
    buildContext: async () => ctxWith(fetchImpl as unknown as typeof fetch),
    updateSession: vi.fn(async () => ({
      mfaRequired: false,
      inviteAcceptanceRequired: false,
      dispensaryId: DISPENSARY,
    })),
    ...overrides,
  };
}

describe('acceptInvitation (C-6)', () => {
  it('accepts via the API and reloads the session', async () => {
    const fetchImpl = okFetch();
    const d = deps(fetchImpl);
    const result = await acceptInvitation(DISPENSARY, d);
    expect(result).toEqual({ ok: true, next: '/dashboard' });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.test/v1/me/dispensaries/${DISPENSARY}/accept-invite`);
    expect(init.method).toBe('POST');
    expect(d.updateSession).toHaveBeenCalledWith({ kind: 'reload' });
  });

  it('sends a promoted, unenrolled user to MFA enrollment next', async () => {
    const result = await acceptInvitation(
      DISPENSARY,
      deps(okFetch(), {
        updateSession: async () => ({
          mfaRequired: true,
          inviteAcceptanceRequired: false,
          dispensaryId: null,
        }),
      }),
    );
    expect(result).toEqual({ ok: true, next: '/two-factor' });
  });

  it('rejects a non-uuid id without calling the API (Zod)', async () => {
    const fetchImpl = okFetch();
    const result = await acceptInvitation('../admin', deps(fetchImpl));
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION_FAILED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a 404 as "no longer pending" and does not reload', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'x' } }), {
          status: 404,
        }),
    );
    const d = deps(fetchImpl);
    const result = await acceptInvitation(DISPENSARY, d);
    expect(result).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(d.updateSession).not.toHaveBeenCalled();
  });

  it('fails closed when the session cannot be reloaded', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await acceptInvitation(
      DISPENSARY,
      deps(okFetch(), { updateSession: async () => null }),
    );
    errorSpy.mockRestore();
    expect(result).toMatchObject({ ok: false, code: 'SESSION_UPDATE_FAILED' });
  });

  it('requires a session', async () => {
    const result = await acceptInvitation(
      DISPENSARY,
      deps(okFetch(), { buildContext: async () => null }),
    );
    expect(result).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
  });
});
