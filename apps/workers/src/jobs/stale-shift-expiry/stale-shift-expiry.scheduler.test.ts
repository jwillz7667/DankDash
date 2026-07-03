/**
 * scheduleStaleShiftExpiryJob wiring tests. Mirrors the offer-expiry scheduler
 * test — pins the cron expression and the registration contract.
 */
import { describe, expect, it, vi } from 'vitest';

const scheduleMock = vi.fn();

vi.mock('node-cron', () => ({
  schedule: scheduleMock,
}));

const { STALE_SHIFT_EXPIRY_CRON_EXPRESSION, scheduleStaleShiftExpiryJob } =
  await import('./stale-shift-expiry.scheduler.js');

describe('STALE_SHIFT_EXPIRY_CRON_EXPRESSION', () => {
  it('fires once a minute (coarse — the inactivity threshold is 45 minutes)', () => {
    expect(STALE_SHIFT_EXPIRY_CRON_EXPRESSION).toBe('0 * * * * *');
  });
});

describe('scheduleStaleShiftExpiryJob', () => {
  it('registers a node-cron task with the expiry expression and no timezone', () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });

    const deps = {
      driverShifts: {} as never,
      logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), child: () => ({}) } as never,
    };

    scheduleStaleShiftExpiryJob(deps);

    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0]?.[0]).toBe('0 * * * * *');
    expect(typeof scheduleMock.mock.calls[0]?.[1]).toBe('function');
    expect(scheduleMock.mock.calls[0]?.[2]).toBeUndefined();
  });
});
