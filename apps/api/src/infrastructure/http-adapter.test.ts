import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { apiAdapterOptions } from './http-adapter.js';

async function resolvedIp(hops: number, xff: string): Promise<string> {
  const app = Fastify(apiAdapterOptions({ TRUST_PROXY_HOPS: hops }));
  app.get('/ip', (req) => ({ ip: req.ip }));
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/ip',
      headers: { 'x-forwarded-for': xff },
      remoteAddress: '10.0.0.5',
    });
    return res.json<{ ip: string }>().ip;
  } finally {
    await app.close();
  }
}

describe('apiAdapterOptions', () => {
  it('uses a numeric hop count, never `true`', () => {
    expect(apiAdapterOptions({ TRUST_PROXY_HOPS: 1 }).trustProxy).toBe(1);
  });

  it('with one trusted hop, a client-forged left-most XFF entry is ignored', async () => {
    // The client sent "1.2.3.4"; the edge appended the real client 203.0.113.9.
    expect(await resolvedIp(1, '1.2.3.4, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('with zero trusted hops the socket address wins', async () => {
    expect(await resolvedIp(0, '1.2.3.4, 203.0.113.9')).toBe('10.0.0.5');
  });
});
