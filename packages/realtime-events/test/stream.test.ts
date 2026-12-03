import { RepositoryError } from '@dankdash/types';
import { describe, expect, it, vi } from 'vitest';
import {
  publishRealtimeEvent,
  REALTIME_STREAM_FIELD,
  REALTIME_STREAM_KEY,
  REALTIME_STREAM_MAXLEN,
  type PublishRealtimeEventInput,
} from '../src/index.js';
import type { Redis } from 'ioredis';

const INPUT: PublishRealtimeEventInput = {
  id: '01900000-0000-7000-8000-000000000001',
  emittedAt: '2026-05-19T12:00:00.000Z',
  source: 'api',
  event: {
    type: 'order:status_changed',
    payload: {
      orderId: '01900000-0000-7000-8000-000000000002',
      customerId: '01900000-0000-7000-8000-000000000003',
      dispensaryId: '01900000-0000-7000-8000-000000000004',
      driverId: null,
      fromStatus: 'placed',
      toStatus: 'accepted',
      changedAt: '2026-05-19T12:00:00.000Z',
    },
  },
};

function fakeRedis(result: string | null): { redis: Redis; xadd: ReturnType<typeof vi.fn> } {
  const xadd = vi.fn(() => Promise.resolve(result));
  return { redis: { xadd } as unknown as Redis, xadd };
}

describe('publishRealtimeEvent', () => {
  it('XADDs the validated envelope under the capped stream and returns the id', async () => {
    const { redis, xadd } = fakeRedis('1700000000000-0');
    await expect(publishRealtimeEvent(redis, INPUT)).resolves.toBe('1700000000000-0');
    const args = xadd.mock.calls[0] as unknown[];
    expect(args.slice(0, 6)).toEqual([
      REALTIME_STREAM_KEY,
      'MAXLEN',
      '~',
      REALTIME_STREAM_MAXLEN.toString(),
      '*',
      REALTIME_STREAM_FIELD,
    ]);
    expect(JSON.parse(String(args[6]))).toMatchObject({ id: INPUT.id, source: 'api' });
  });

  it('refuses to report success when XADD returns null', async () => {
    const { redis } = fakeRedis(null);
    await expect(publishRealtimeEvent(redis, INPUT)).rejects.toBeInstanceOf(RepositoryError);
  });

  it('never writes a malformed envelope to the stream', async () => {
    const { redis, xadd } = fakeRedis('1-0');
    await expect(
      publishRealtimeEvent(redis, { ...INPUT, emittedAt: 'not a date' }),
    ).rejects.toThrow();
    expect(xadd).not.toHaveBeenCalled();
  });
});
