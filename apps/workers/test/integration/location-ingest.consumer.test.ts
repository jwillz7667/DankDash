/**
 * Location ingest consumer against a real Redis stream (audit H-20):
 * one poison entry no longer holds back the rest of its batch, and after
 * `maxDeliveries` it is moved to the dead-letter stream and ACKed.
 */
import { type Logger } from '@dankdash/config';
import { REALTIME_STREAM_KEY, publishRealtimeEvent } from '@dankdash/realtime-events';
import { Redis } from 'ioredis';
import { pino } from 'pino';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocationIngestConsumer } from '../../src/jobs/location-ingest/location-ingest.consumer.js';
import type { LocationIngestItem } from '../../src/jobs/location-ingest/types.js';

const LOGGER = pino({ level: 'silent' }) as unknown as Logger;
const POISON_DRIVER = uuidv7();

async function publishPing(redis: Redis, driverId: string): Promise<string> {
  return publishRealtimeEvent(redis, {
    id: uuidv7(),
    emittedAt: new Date().toISOString(),
    source: 'api',
    event: {
      type: 'driver:location',
      payload: {
        driverId,
        orderId: null,
        customerId: null,
        dispensaryId: null,
        lat: 44.97,
        lng: -93.26,
        accuracyMeters: 5,
        speedMps: null,
        headingDeg: null,
        recordedAt: new Date().toISOString(),
      },
    },
  });
}

function sqlError(code: string, message: string): Error {
  // drizzle wraps the driver error; the SQLSTATE sits on the cause.
  const cause = Object.assign(new Error(message), { code });
  return new Error(`Failed query: ${message}`, { cause });
}

describe('LocationIngestConsumer poison handling', () => {
  let redis: Redis;
  let producer: Redis;
  const group = `test-ingest-${uuidv7()}`;
  const transientGroup = `test-ingest-transient-${uuidv7()}`;
  const dataGroup = `test-ingest-data-${uuidv7()}`;
  const deadLetter = `test:dead-letter:${uuidv7()}`;

  beforeAll(() => {
    const url = process.env['REDIS_TEST_URL'];
    if (url === undefined || url === '') throw new TypeError('REDIS_TEST_URL is not set');
    redis = new Redis(url, { maxRetriesPerRequest: null });
    producer = new Redis(url, { maxRetriesPerRequest: 1 });
  });

  afterAll(async () => {
    for (const g of [group, transientGroup, dataGroup]) {
      await redis.xgroup('DESTROY', REALTIME_STREAM_KEY, g);
    }
    await redis.del(deadLetter);
    redis.disconnect();
    producer.disconnect();
  });

  it('commits the good entries, retries the poison one, then dead-letters it', async () => {
    const written: string[] = [];
    const committed: string[] = [];
    const consumer = new LocationIngestConsumer({
      redis,
      logger: LOGGER,
      group,
      blockMs: 50,
      recoverIdleMs: 0,
      maxDeliveries: 2,
      deadLetterStreamKey: deadLetter,
      flushBatch: (items: readonly LocationIngestItem[]) => {
        if (items.some((i) => i.payload.driverId === POISON_DRIVER)) {
          return Promise.reject(sqlError('22003', 'numeric field overflow'));
        }
        written.push(...items.map((i) => i.streamId));
        return Promise.resolve();
      },
      onCommitted: (item) => {
        committed.push(item.streamId);
        return Promise.resolve();
      },
    });
    await consumer.ensureGroup();

    const goodA = await publishPing(producer, uuidv7());
    const poison = await publishPing(producer, POISON_DRIVER);
    const goodB = await publishPing(producer, uuidv7());

    await consumer.runOnce();
    expect(written).toEqual([goodA, goodB]);
    expect(committed).toEqual([goodA, goodB]);
    const pending = (await redis.xpending(REALTIME_STREAM_KEY, group)) as [number, ...unknown[]];
    expect(pending[0]).toBe(1);

    // Second delivery reaches maxDeliveries: parked and ACKed.
    await consumer.runOnce();
    const after = (await redis.xpending(REALTIME_STREAM_KEY, group)) as [number, ...unknown[]];
    expect(after[0]).toBe(0);
    const parked = await redis.xrange(deadLetter, '-', '+');
    expect(parked).toHaveLength(1);
    const fields = parked[0]?.[1] ?? [];
    expect(fields[fields.indexOf('streamId') + 1]).toBe(poison);
    expect(fields[fields.indexOf('error') + 1]).toBe('Failed query: numeric field overflow');
    expect(written).toEqual([goodA, goodB]);
  });
  it('never dead-letters during a database outage, however often entries were delivered', async () => {
    const deadLetterKey = `${deadLetter}:transient`;
    let databaseUp = false;
    const written: string[] = [];
    const consumer = new LocationIngestConsumer({
      redis,
      logger: LOGGER,
      group: transientGroup,
      blockMs: 50,
      recoverIdleMs: 0,
      maxDeliveries: 2,
      deadLetterStreamKey: deadLetterKey,
      flushBatch: (items: readonly LocationIngestItem[]) => {
        if (!databaseUp) {
          return Promise.reject(sqlError('08006', 'connection failure'));
        }
        written.push(...items.map((i) => i.streamId));
        return Promise.resolve();
      },
    });
    await consumer.ensureGroup();
    const a = await publishPing(producer, uuidv7());
    const b = await publishPing(producer, uuidv7());

    for (let i = 0; i < 4; i += 1) await consumer.runOnce();
    expect(await redis.xlen(deadLetterKey)).toBe(0);
    const pending = (await redis.xpending(REALTIME_STREAM_KEY, transientGroup)) as [
      number,
      ...unknown[],
    ];
    expect(pending[0]).toBe(2);

    databaseUp = true;
    await consumer.runOnce();
    expect(written).toEqual([a, b]);
    const after = (await redis.xpending(REALTIME_STREAM_KEY, transientGroup)) as [
      number,
      ...unknown[],
    ];
    expect(after[0]).toBe(0);
    await redis.del(deadLetterKey);
  });

  it('dead-letters a lone entry that fails with a data error (SQLSTATE 22/23)', async () => {
    const deadLetterKey = `${deadLetter}:data`;
    const consumer = new LocationIngestConsumer({
      redis,
      logger: LOGGER,
      group: dataGroup,
      blockMs: 50,
      recoverIdleMs: 0,
      maxDeliveries: 2,
      deadLetterStreamKey: deadLetterKey,
      flushBatch: () => Promise.reject(sqlError('22003', 'numeric field overflow')),
    });
    await consumer.ensureGroup();
    const poison = await publishPing(producer, POISON_DRIVER);

    await consumer.runOnce();
    await consumer.runOnce();
    const parked = await redis.xrange(deadLetterKey, '-', '+');
    expect(parked).toHaveLength(1);
    const fields = parked[0]?.[1] ?? [];
    expect(fields[fields.indexOf('streamId') + 1]).toBe(poison);
    await redis.del(deadLetterKey);
  });
});
