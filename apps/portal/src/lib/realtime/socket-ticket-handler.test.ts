import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client.js';
import { type ServerApiContext } from '../api/server-client.js';
import { handleSocketTicketRequest } from './socket-ticket-handler.js';
import { fetchSocketTicket, isFatalTicketError, RealtimeTicketError } from './ticket.js';

function sameOriginRequest(overrides: Record<string, string> = {}): Request {
  return new Request('https://portal.test/api/portal/realtime/ticket', {
    method: 'POST',
    headers: {
      host: 'portal.test',
      origin: 'https://portal.test',
      'sec-fetch-site': 'same-origin',
      ...overrides,
    },
  });
}

function contextWith(fetchImpl: typeof fetch, dispensary = true): ServerApiContext {
  return {
    client: new ApiClient({ baseUrl: 'https://api.test', accessToken: 'access-1', fetchImpl }),
    user: { id: 'u-1', email: 'a@b.test', role: 'manager' },
    dispensary: dispensary ? { id: 'd-1', name: 'North Loop', staffRole: 'manager' } : null,
  };
}

describe('handleSocketTicketRequest (H-18)', () => {
  it('exchanges the server-held access token for a ticket and returns only the ticket', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ticket: 't-1', expiresAt: '2026-12-02T12:01:00Z' }), {
          status: 200,
        }),
    ) as unknown as typeof fetch;
    const res = await handleSocketTicketRequest(sameOriginRequest(), {
      buildContext: async () => contextWith(fetchImpl),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ ticket: 't-1', expiresAt: '2026-12-02T12:01:00Z' });
    expect(JSON.stringify(body)).not.toContain('access-1');
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://api.test/v1/auth/socket-ticket');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer access-1');
  });

  it('401s without a usable session', async () => {
    const res = await handleSocketTicketRequest(sameOriginRequest(), {
      buildContext: async () => null,
    });
    expect(res.status).toBe(401);
  });

  it('403s without a dispensary context', async () => {
    const res = await handleSocketTicketRequest(sameOriginRequest(), {
      buildContext: async () => contextWith(vi.fn() as unknown as typeof fetch, false),
    });
    expect(res.status).toBe(403);
  });

  it.each([
    { 'sec-fetch-site': 'cross-site', origin: 'https://evil.test' },
    { origin: 'https://evil.test', 'sec-fetch-site': 'same-origin' },
  ])('refuses cross-origin callers %j', async (headers) => {
    const buildContext = vi.fn();
    const res = await handleSocketTicketRequest(sameOriginRequest(headers), { buildContext });
    expect(res.status).toBe(403);
    expect(buildContext).not.toHaveBeenCalled();
  });

  it('relays an API refusal with its status', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'no' } }), {
          status: 401,
        }),
    ) as unknown as typeof fetch;
    const res = await handleSocketTicketRequest(sameOriginRequest(), {
      buildContext: async () => contextWith(fetchImpl),
    });
    expect(res.status).toBe(401);
  });
});

describe('fetchSocketTicket', () => {
  it('POSTs to the portal ticket route and returns the ticket', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ ticket: 't-9', expiresAt: 'x' }), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(fetchSocketTicket(fetchImpl)).resolves.toBe('t-9');
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/portal/realtime/ticket');
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
  });

  it('classifies 401/403 as fatal and 5xx/network as retryable', async () => {
    const unauth = vi.fn(
      async () => new Response('{}', { status: 401 }),
    ) as unknown as typeof fetch;
    const err = await fetchSocketTicket(unauth).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RealtimeTicketError);
    expect(isFatalTicketError(err)).toBe(true);

    const down = vi.fn(async () => {
      throw new TypeError('network');
    }) as unknown as typeof fetch;
    const err2 = await fetchSocketTicket(down).catch((e: unknown) => e);
    expect(isFatalTicketError(err2)).toBe(false);
  });
});
