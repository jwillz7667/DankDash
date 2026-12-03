import { REALTIME_CONTROL_CHANNEL } from '@dankdash/realtime-events';
import { describe, expect, it } from 'vitest';
import {
  ACTIVE_CACHE_TTL_SECONDS,
  SessionRevocationService,
} from './session-revocation.service.js';
import type { Redis } from 'ioredis';

const SID = '01936f3e-1111-7000-8000-000000000001';
const SID2 = '01936f3e-1111-7000-8000-000000000002';
const USER = '01936f3e-2222-7000-8000-000000000002';

class FakeRedis {
  readonly store = new Map<string, { value: string; ttl: number }>();
  readonly published: Array<[string, string]> = [];
  failReads = false;

  get(key: string): Promise<string | null> {
    if (this.failReads) return Promise.reject(new TypeError('redis down'));
    return Promise.resolve(this.store.get(key)?.value ?? null);
  }
  set(key: string, value: string, _ex: 'EX', ttl: number): Promise<'OK'> {
    this.store.set(key, { value, ttl });
    return Promise.resolve('OK');
  }
  publish(channel: string, message: string): Promise<number> {
    this.published.push([channel, message]);
    return Promise.resolve(1);
  }
  pipeline(): { set: FakeRedis['set']; exec: () => Promise<unknown[]> } {
    const ops: Array<() => Promise<unknown>> = [];
    return {
      set: (key: string, value: string, ex: 'EX', ttl: number) => {
        ops.push(() => this.set(key, value, ex, ttl));
        return Promise.resolve('OK' as const);
      },
      exec: async () => Promise.all(ops.map((op) => op())),
    };
  }
}

function build(state: { userId: string; revoked: boolean } | null): {
  svc: SessionRevocationService;
  redis: FakeRedis;
  lookups: string[];
} {
  const redis = new FakeRedis();
  const lookups: string[] = [];
  const svc = new SessionRevocationService(
    {
      findRevocationState: (id: string) => {
        lookups.push(id);
        return Promise.resolve(state);
      },
    },
    redis as unknown as Redis,
    { accessTtlSeconds: 900 },
  );
  return { svc, redis, lookups };
}

describe('SessionRevocationService', () => {
  it('active session: DB lookup once, then served from a short-lived cache', async () => {
    const { svc, redis, lookups } = build({ userId: USER, revoked: false });
    expect(await svc.isRevoked(SID, USER)).toBe(false);
    expect(await svc.isRevoked(SID, USER)).toBe(false);
    expect(lookups).toEqual([SID]);
    expect(redis.store.get(`auth:sid:${SID}`)).toEqual({
      value: 'a',
      ttl: ACTIVE_CACHE_TTL_SECONDS,
    });
  });

  it('revoked session, or one owned by another user, is revoked', async () => {
    expect(await build({ userId: USER, revoked: true }).svc.isRevoked(SID, USER)).toBe(true);
    expect(await build({ userId: 'someone-else', revoked: false }).svc.isRevoked(SID, USER)).toBe(
      true,
    );
  });

  it('a sid without a session row is not revoked and is not cached', async () => {
    const { svc, redis } = build(null);
    expect(await svc.isRevoked(SID, USER)).toBe(false);
    expect(redis.store.size).toBe(0);
  });

  it('falls back to Postgres when the cache read fails', async () => {
    const { svc, redis, lookups } = build({ userId: USER, revoked: true });
    redis.failReads = true;
    expect(await svc.isRevoked(SID, USER)).toBe(true);
    expect(lookups).toEqual([SID]);
  });

  it('propagates a Postgres failure (fail closed)', async () => {
    const redis = new FakeRedis();
    const svc = new SessionRevocationService(
      { findRevocationState: () => Promise.reject(new TypeError('pg down')) },
      redis as unknown as Redis,
      { accessTtlSeconds: 900 },
    );
    await expect(svc.isRevoked(SID, USER)).rejects.toThrow('pg down');
  });

  it('markRevoked overrides a cached "active" immediately and notifies realtime', async () => {
    const { svc, redis } = build({ userId: USER, revoked: false });
    expect(await svc.isRevoked(SID, USER)).toBe(false);
    await svc.markRevoked([SID, SID2]);
    expect(await svc.isRevoked(SID, USER)).toBe(true);
    expect(redis.store.get(`auth:sid:${SID2}`)).toEqual({ value: 'r', ttl: 960 });
    expect(redis.published).toHaveLength(1);
    expect(redis.published[0]?.[0]).toBe(REALTIME_CONTROL_CHANNEL);
    expect(JSON.parse(redis.published[0]![1])).toEqual({
      type: 'session_revoked',
      sessionIds: [SID, SID2],
    });
  });

  it('markRevoked with nothing to revoke is a no-op', async () => {
    const { svc, redis } = build(null);
    await svc.markRevoked([]);
    expect(redis.published).toHaveLength(0);
  });
});
