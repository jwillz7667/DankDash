import { HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { HealthController } from './health.controller.js';
import type { RedisClient } from '../../infrastructure/redis.module.js';
import type { Pool } from '@dankdash/db';
import type { RedisMetrics } from '@dankdash/observability';

const SECRET_DETAIL = 'connect ECONNREFUSED 10.42.7.3:5432 password authentication failed';

function controller(pgFails: boolean, redisFails: boolean): HealthController {
  const pool = {
    sql: (): Promise<unknown> =>
      pgFails ? Promise.reject(new TypeError(SECRET_DETAIL)) : Promise.resolve([]),
  } as unknown as Pool;
  const redis = {
    ping: (): Promise<string> =>
      redisFails
        ? Promise.reject(new TypeError('getaddrinfo ENOTFOUND redis.railway.internal'))
        : Promise.resolve('PONG'),
    info: (): Promise<string> => Promise.resolve('connected_clients:1'),
  } as unknown as RedisClient;
  const metrics = { setRedisGaugesFrom: (): void => undefined } as unknown as RedisMetrics;
  return new HealthController(pool, redis, metrics);
}

describe('HealthController.ready', () => {
  it('returns generic reasons and never echoes driver errors', async () => {
    const err = await controller(true, true)
      .ready()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    const body = JSON.stringify((err as HttpException).getResponse());
    expect(body).toContain('"postgres":"unavailable"');
    expect(body).toContain('"redis":"unavailable"');
    expect(body).not.toContain('ECONNREFUSED');
    expect(body).not.toContain('railway.internal');
    expect((err as HttpException).getStatus()).toBe(503);
  });

  it('reports ok for healthy dependencies', async () => {
    const res = await controller(false, false).ready();
    expect(res.checks.postgres.ok).toBe(true);
    expect(res.checks.redis.ok).toBe(true);
  });
});
