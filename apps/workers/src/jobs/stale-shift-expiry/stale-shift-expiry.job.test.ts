/**
 * Unit tests for runStaleShiftExpiryJob. The DB staleness/eligibility rules
 * are covered by the repository integration test; here we pin the tick wiring:
 *   - the supplied `now` + threshold flow through to the repo
 *   - each candidate is closed via `expireStaleShift`; a null result (the
 *     driver self-healed under the lock) counts as `healed`, not `ended`
 *   - one `driver:shift_ended` envelope is published per shift actually ended
 *   - a per-shift close failure is isolated (counted, logged) and never aborts
 *     the batch, and no event is published for it
 *   - a single publish failure is logged and does not abort the rest
 *   - the info line fires only when something was ended or errored
 */
import {
  type DriverShiftsRepository,
  type ExpiredStaleShift,
  type StaleOpenShift,
} from '@dankdash/db';
import { type PublishRealtimeEventInput } from '@dankdash/realtime-events';
import { describe, expect, it, vi } from 'vitest';
import { runStaleShiftExpiryJob } from './stale-shift-expiry.job.js';

interface CapturedLog {
  readonly level: 'info' | 'warn' | 'error';
  readonly fields: Record<string, unknown>;
  readonly message: string;
}

function makeLogger(): {
  logger: {
    info: (f: Record<string, unknown>, m: string) => void;
    warn: (f: Record<string, unknown>, m: string) => void;
    error: (f: Record<string, unknown>, m: string) => void;
    child: () => unknown;
  };
  logs: CapturedLog[];
} {
  const logs: CapturedLog[] = [];
  const logger = {
    child: (): unknown => logger,
    info: (fields: Record<string, unknown>, message: string): void => {
      logs.push({ level: 'info', fields, message });
    },
    warn: (fields: Record<string, unknown>, message: string): void => {
      logs.push({ level: 'warn', fields, message });
    },
    error: (fields: Record<string, unknown>, message: string): void => {
      logs.push({ level: 'error', fields, message });
    },
  };
  return { logger, logs };
}

function candidate(seq: number): StaleOpenShift {
  return {
    shiftId: `00000000-0000-7000-8000-0000000000f${seq}`,
    driverId: `00000000-0000-7000-8000-0000000000d${seq}`,
  };
}

function expired(c: StaleOpenShift): ExpiredStaleShift {
  return { shiftId: c.shiftId, driverId: c.driverId };
}

const NOW = new Date('2026-05-19T18:00:00.000Z');

describe('runStaleShiftExpiryJob', () => {
  it('passes now + threshold to the scan and per-shift close', async () => {
    const scanCalls: { now: Date; threshold: number }[] = [];
    const closeCalls: { shiftId: string; now: Date; threshold: number }[] = [];
    const c = candidate(1);
    const repo = {
      findStaleOpenShifts: (now: Date, threshold: number): Promise<readonly StaleOpenShift[]> => {
        scanCalls.push({ now, threshold });
        return Promise.resolve([c]);
      },
      expireStaleShift: (
        shiftId: string,
        now: Date,
        threshold: number,
      ): Promise<ExpiredStaleShift | null> => {
        closeCalls.push({ shiftId, now, threshold });
        return Promise.resolve(expired(c));
      },
    } as unknown as DriverShiftsRepository;
    const { logger } = makeLogger();

    const summary = await runStaleShiftExpiryJob({
      now: NOW,
      deps: { driverShifts: repo, logger: logger as never, thresholdMs: 42 },
    });

    expect(scanCalls).toEqual([{ now: NOW, threshold: 42 }]);
    expect(closeCalls).toEqual([{ shiftId: c.shiftId, now: NOW, threshold: 42 }]);
    expect(summary).toEqual({ considered: 1, ended: 1, healed: 0, errors: 0 });
  });

  it('counts a null close result as healed, not ended, and publishes no event', async () => {
    const c1 = candidate(1);
    const c2 = candidate(2);
    const repo = {
      findStaleOpenShifts: vi.fn().mockResolvedValue([c1, c2]),
      expireStaleShift: vi
        .fn()
        .mockResolvedValueOnce(expired(c1)) // ended
        .mockResolvedValueOnce(null), // self-healed under the lock
    } as unknown as DriverShiftsRepository;
    const { logger } = makeLogger();
    const published: PublishRealtimeEventInput[] = [];

    const summary = await runStaleShiftExpiryJob({
      now: NOW,
      deps: {
        driverShifts: repo,
        logger: logger as never,
        publish: (input) => {
          published.push(input);
          return Promise.resolve('0-1');
        },
        idGen: () => 'id-1',
      },
    });

    expect(summary).toEqual({ considered: 2, ended: 1, healed: 1, errors: 0 });
    expect(published).toHaveLength(1);
    expect(published[0]?.event).toEqual({
      type: 'driver:shift_ended',
      payload: {
        driverId: c1.driverId,
        shiftId: c1.shiftId,
        reason: 'inactivity_timeout',
        endedAt: NOW.toISOString(),
      },
    });
  });

  it('isolates a per-shift close failure and still processes the rest', async () => {
    const c1 = candidate(1);
    const c2 = candidate(2);
    const repo = {
      findStaleOpenShifts: vi.fn().mockResolvedValue([c1, c2]),
      expireStaleShift: vi
        .fn()
        .mockRejectedValueOnce(new Error('row lock timeout'))
        .mockResolvedValueOnce(expired(c2)),
    } as unknown as DriverShiftsRepository;
    const { logger, logs } = makeLogger();
    const published: PublishRealtimeEventInput[] = [];

    const summary = await runStaleShiftExpiryJob({
      now: NOW,
      deps: {
        driverShifts: repo,
        logger: logger as never,
        publish: (input) => {
          published.push(input);
          return Promise.resolve('0-1');
        },
        idGen: () => 'id',
      },
    });

    expect(summary).toEqual({ considered: 2, ended: 1, healed: 0, errors: 1 });
    // Only the successful shift published an event.
    expect(published).toHaveLength(1);
    expect(published[0]?.event.payload).toMatchObject({ shiftId: c2.shiftId });
    const errored = logs.filter((l) => l.level === 'error');
    expect(errored).toHaveLength(1);
    expect(errored[0]?.fields).toMatchObject({ shiftId: c1.shiftId });
  });

  it('isolates a single publish failure and still ends the rest', async () => {
    const c1 = candidate(1);
    const c2 = candidate(2);
    const repo = {
      findStaleOpenShifts: vi.fn().mockResolvedValue([c1, c2]),
      expireStaleShift: vi
        .fn()
        .mockResolvedValueOnce(expired(c1))
        .mockResolvedValueOnce(expired(c2)),
    } as unknown as DriverShiftsRepository;
    const { logger, logs } = makeLogger();
    const okShiftIds: string[] = [];

    const summary = await runStaleShiftExpiryJob({
      now: NOW,
      deps: {
        driverShifts: repo,
        logger: logger as never,
        publish: (input) => {
          if (
            input.event.type === 'driver:shift_ended' &&
            input.event.payload.shiftId === c1.shiftId
          ) {
            return Promise.reject(new Error('xadd down'));
          }
          if (input.event.type === 'driver:shift_ended')
            okShiftIds.push(input.event.payload.shiftId);
          return Promise.resolve('0-1');
        },
        idGen: () => 'id',
      },
    });

    // Both shifts ended (the publish failure never rolls back the DB close).
    expect(summary).toEqual({ considered: 2, ended: 2, healed: 0, errors: 0 });
    expect(okShiftIds).toEqual([c2.shiftId]);
    const warned = logs.filter((l) => l.level === 'warn');
    expect(warned).toHaveLength(1);
    expect(warned[0]?.fields).toMatchObject({ shiftId: c1.shiftId });
  });

  it('stays silent when nothing was ended or errored (all healed / empty)', async () => {
    const c1 = candidate(1);
    const repo = {
      findStaleOpenShifts: vi.fn().mockResolvedValue([c1]),
      expireStaleShift: vi.fn().mockResolvedValue(null),
    } as unknown as DriverShiftsRepository;
    const { logger, logs } = makeLogger();

    const summary = await runStaleShiftExpiryJob({
      now: NOW,
      deps: { driverShifts: repo, logger: logger as never },
    });

    expect(summary).toEqual({ considered: 1, ended: 0, healed: 1, errors: 0 });
    expect(logs).toEqual([]);
  });

  it('surfaces a scan rejection to the caller', async () => {
    const repo = {
      findStaleOpenShifts: vi.fn().mockRejectedValue(new Error('db gone')),
    } as unknown as DriverShiftsRepository;
    const { logger } = makeLogger();

    await expect(
      runStaleShiftExpiryJob({ now: NOW, deps: { driverShifts: repo, logger: logger as never } }),
    ).rejects.toThrow('db gone');
  });
});
