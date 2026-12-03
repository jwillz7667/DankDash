/**
 * RedisDedupeStore against a real Redis: reserve is exclusive, commit
 * extends the TTL, release frees the key for a retry (audit M-25).
 */
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisDedupeStore } from '../../src/lib/redis-dedupe-store.js';

describe('RedisDedupeStore', () => {
  let redis: Redis;
  const prefix = `test:dedupe:${String(Date.now())}:`;

  beforeAll(() => {
    const url = process.env['REDIS_TEST_URL'];
    if (url === undefined || url === '') throw new TypeError('REDIS_TEST_URL is not set');
    redis = new Redis(url, { maxRetriesPerRequest: 1 });
  });

  afterAll(async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length > 0) await redis.del(...keys);
    redis.disconnect();
  });

  it('reserves exclusively, commits the full window and releases for retry', async () => {
    const store = new RedisDedupeStore(redis, prefix);
    expect(await store.acquire('k', 30)).toBe(true);
    expect(await store.acquire('k', 30)).toBe(false);
    await store.commit('k', 3_600);
    const ttl = await redis.ttl(`${prefix}k`);
    expect(ttl).toBeGreaterThan(30);
    await store.release('k');
    expect(await store.acquire('k', 30)).toBe(true);
  });
});
