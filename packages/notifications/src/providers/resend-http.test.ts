import { describe, expect, it, vi } from 'vitest';
import { createResendHttpEmailsApi } from './resend-http.js';

const PAYLOAD = { from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't' };

function respond(status: number, body: string): typeof fetch {
  return vi.fn(() =>
    Promise.resolve(new Response(body.length > 0 ? body : null, { status, statusText: 'X' })),
  ) as unknown as typeof fetch;
}

describe('createResendHttpEmailsApi', () => {
  it('POSTs to /emails with the bearer key and returns the id', async () => {
    const fetchFn = respond(200, JSON.stringify({ id: 'em_1' }));
    const api = createResendHttpEmailsApi({
      apiKey: 'k',
      fetch: fetchFn,
      baseUrl: 'https://r.example/',
    });
    await expect(api.send(PAYLOAD)).resolves.toEqual({ data: { id: 'em_1' }, error: null });
    const [url, init] = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toBe('https://r.example/emails');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer k');
    expect(JSON.parse(String(init.body))).toEqual(PAYLOAD);
  });

  it('maps an error body, including the error name', async () => {
    const api = createResendHttpEmailsApi({
      apiKey: 'k',
      fetch: respond(422, JSON.stringify({ name: 'validation_error', message: 'bad to' })),
    });
    await expect(api.send(PAYLOAD)).resolves.toEqual({
      data: null,
      error: { message: 'bad to', statusCode: 422, name: 'validation_error' },
    });
  });

  it('handles empty and non-JSON bodies', async () => {
    const empty = createResendHttpEmailsApi({ apiKey: 'k', fetch: respond(500, '') });
    await expect(empty.send(PAYLOAD)).resolves.toEqual({
      data: null,
      error: { message: 'X', statusCode: 500 },
    });
    const html = createResendHttpEmailsApi({ apiKey: 'k', fetch: respond(502, '<html>') });
    const out = await html.send(PAYLOAD);
    expect(out.error?.message).toMatch(/non-JSON/);
    const scalar = createResendHttpEmailsApi({ apiKey: 'k', fetch: respond(200, '"x"') });
    await expect(scalar.send(PAYLOAD)).resolves.toMatchObject({ data: null });
  });

  it('falls back to the global fetch when none is injected', async () => {
    const globalFetch = respond(200, JSON.stringify({ id: 'em_global' }));
    vi.stubGlobal('fetch', globalFetch);
    try {
      const api = createResendHttpEmailsApi({ apiKey: 'k' });
      await expect(api.send(PAYLOAD)).resolves.toEqual({
        data: { id: 'em_global' },
        error: null,
      });
      expect(globalFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
