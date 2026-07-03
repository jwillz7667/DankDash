import { describe, expect, it } from 'vitest';
import {
  SCHEDULED_DISPATCH_LEAD_MINUTES,
  SCHEDULED_DISPATCH_LEAD_MS,
  isScheduledDispatchDue,
  scheduledDispatchReleaseAt,
} from '../src/index.js';

const SCHEDULED = new Date('2026-05-18T15:00:00.000Z');

describe('scheduling constants', () => {
  it('lead ms is minutes × 60_000', () => {
    expect(SCHEDULED_DISPATCH_LEAD_MS).toBe(SCHEDULED_DISPATCH_LEAD_MINUTES * 60_000);
  });
});

describe('scheduledDispatchReleaseAt', () => {
  it('subtracts the lead from the scheduled instant', () => {
    expect(scheduledDispatchReleaseAt(SCHEDULED).toISOString()).toBe('2026-05-18T14:40:00.000Z');
  });
});

describe('isScheduledDispatchDue', () => {
  it('treats an ASAP (null) order as always due', () => {
    expect(isScheduledDispatchDue(null, new Date('2020-01-01T00:00:00Z'))).toBe(true);
  });

  it('is false strictly before the release instant', () => {
    const justBefore = new Date(scheduledDispatchReleaseAt(SCHEDULED).getTime() - 1);
    expect(isScheduledDispatchDue(SCHEDULED, justBefore)).toBe(false);
  });

  it('is true exactly at the release instant', () => {
    expect(isScheduledDispatchDue(SCHEDULED, scheduledDispatchReleaseAt(SCHEDULED))).toBe(true);
  });

  it('is true after the release instant', () => {
    expect(isScheduledDispatchDue(SCHEDULED, SCHEDULED)).toBe(true);
  });
});
