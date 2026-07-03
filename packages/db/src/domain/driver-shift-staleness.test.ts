import { describe, expect, it } from 'vitest';
import {
  STALE_SHIFT_INACTIVITY_MS,
  isDriverShiftStale,
  shiftLastActivityAt,
} from './driver-shift-staleness.js';

const NOW = new Date('2026-05-19T18:00:00.000Z');
const minutesAgo = (m: number): Date => new Date(NOW.getTime() - m * 60 * 1000);

describe('shiftLastActivityAt', () => {
  it('uses the last location ping when present', () => {
    const startedAt = minutesAgo(120);
    const currentLocationUpdatedAt = minutesAgo(5);
    expect(shiftLastActivityAt({ startedAt, currentLocationUpdatedAt })).toBe(
      currentLocationUpdatedAt,
    );
  });

  it('falls back to the shift start when no ping has ever landed', () => {
    const startedAt = minutesAgo(10);
    expect(shiftLastActivityAt({ startedAt, currentLocationUpdatedAt: null })).toBe(startedAt);
  });
});

describe('isDriverShiftStale', () => {
  it('is not stale while the driver keeps pinging (recent location)', () => {
    expect(
      isDriverShiftStale(
        { startedAt: minutesAgo(300), currentLocationUpdatedAt: minutesAgo(2) },
        NOW,
      ),
    ).toBe(false);
  });

  it('is stale once the last ping predates the inactivity window', () => {
    expect(
      isDriverShiftStale(
        { startedAt: minutesAgo(300), currentLocationUpdatedAt: minutesAgo(46) },
        NOW,
      ),
    ).toBe(true);
  });

  it('treats a never-pinged shift by its start time', () => {
    expect(
      isDriverShiftStale({ startedAt: minutesAgo(46), currentLocationUpdatedAt: null }, NOW),
    ).toBe(true);
    expect(
      isDriverShiftStale({ startedAt: minutesAgo(10), currentLocationUpdatedAt: null }, NOW),
    ).toBe(false);
  });

  it('treats the exact threshold boundary as still-fresh (strict <)', () => {
    const atThreshold = new Date(NOW.getTime() - STALE_SHIFT_INACTIVITY_MS);
    expect(
      isDriverShiftStale(
        { startedAt: minutesAgo(300), currentLocationUpdatedAt: atThreshold },
        NOW,
      ),
    ).toBe(false);
    const justPastThreshold = new Date(NOW.getTime() - STALE_SHIFT_INACTIVITY_MS - 1);
    expect(
      isDriverShiftStale(
        { startedAt: minutesAgo(300), currentLocationUpdatedAt: justPastThreshold },
        NOW,
      ),
    ).toBe(true);
  });

  it('honors a caller-supplied threshold override', () => {
    const snapshot = { startedAt: minutesAgo(300), currentLocationUpdatedAt: minutesAgo(20) };
    expect(isDriverShiftStale(snapshot, NOW, 10 * 60 * 1000)).toBe(true);
    expect(isDriverShiftStale(snapshot, NOW, 30 * 60 * 1000)).toBe(false);
  });
});
