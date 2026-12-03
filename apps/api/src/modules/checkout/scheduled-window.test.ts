/**
 * Unit tests for `resolveScheduledFor` — the checkout scheduling-window
 * gate. Pins the three rejection reasons (each carries a machine-readable
 * `details.code`), the ASAP passthrough, and the exact 1-hour lead boundary.
 * `now` is injected so the bounds are deterministic and clock-independent.
 */
import { ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  assertScheduledDispatchWithinHours,
  MAX_SCHEDULE_HORIZON_MS,
  MIN_SCHEDULE_LEAD_MS,
  resolveScheduledFor,
} from './scheduled-window.js';
import type { DispensaryHours } from '@dankdash/dispensaries';

const NOW = new Date('2026-05-19T14:00:00.000Z');

function iso(offsetMs: number): string {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

describe('resolveScheduledFor', () => {
  it('returns null for an ASAP order (undefined input)', () => {
    expect(resolveScheduledFor(undefined, NOW)).toBeNull();
  });

  it('returns the Date for a valid 3-hour-ahead slot', () => {
    const raw = iso(3 * 60 * 60 * 1000);

    const resolved = resolveScheduledFor(raw, NOW);

    expect(resolved).toEqual(new Date(raw));
  });

  it('accepts a slot exactly at the 1-hour minimum lead', () => {
    const raw = iso(MIN_SCHEDULE_LEAD_MS);

    const resolved = resolveScheduledFor(raw, NOW);

    expect(resolved).toEqual(new Date(raw));
  });

  it('rejects a slot just under the 1-hour lead with SCHEDULED_TOO_SOON', () => {
    const raw = iso(MIN_SCHEDULE_LEAD_MS - 1000);

    try {
      resolveScheduledFor(raw, NOW);
      expect.unreachable('expected resolveScheduledFor to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).details.code).toBe('SCHEDULED_TOO_SOON');
    }
  });

  it('rejects a slot beyond the 7-day horizon with SCHEDULED_TOO_FAR', () => {
    const raw = iso(MAX_SCHEDULE_HORIZON_MS + 1000);

    try {
      resolveScheduledFor(raw, NOW);
      expect.unreachable('expected resolveScheduledFor to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).details.code).toBe('SCHEDULED_TOO_FAR');
    }
  });
});

describe('assertScheduledDispatchWithinHours (H-4: dispatch lead vs opening time)', () => {
  const CHI = 'America/Chicago';
  const STATE_CAP_HOURS: DispensaryHours = {
    mon: { open: '08:00', close: '26:00' },
    tue: { open: '08:00', close: '26:00' },
    wed: { open: '08:00', close: '26:00' },
    thu: { open: '08:00', close: '26:00' },
    fri: { open: '08:00', close: '26:00' },
    sat: { open: '08:00', close: '26:00' },
    sun: { open: '08:00', close: '26:00' },
  };
  const TEN_AM_TUESDAY: DispensaryHours = {
    ...STATE_CAP_HOURS,
    tue: { open: '10:00', close: '21:00' },
  };

  function codeOf(slotIso: string, hours: DispensaryHours = STATE_CAP_HOURS): unknown {
    try {
      assertScheduledDispatchWithinHours(new Date(slotIso), hours, CHI);
    } catch (err) {
      if (err instanceof ValidationError) return err.details['code'];
      throw err;
    }
    return null;
  }

  it('is a no-op for an ASAP order', () => {
    expect(() => assertScheduledDispatchWithinHours(null, STATE_CAP_HOURS, CHI)).not.toThrow();
  });

  it('rejects an 08:00 slot: dispatch would be released at 07:40, inside the 02:00-08:00 ban', () => {
    // 2026-05-19 is a Tuesday; 08:00 CDT = 13:00Z.
    let caught: unknown;
    try {
      assertScheduledDispatchWithinHours(
        new Date('2026-05-19T13:00:00.000Z'),
        STATE_CAP_HOURS,
        CHI,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    const details = (caught as ValidationError).details;
    expect(details['code']).toBe('SCHEDULED_BEFORE_DISPATCH_WINDOW');
    expect(details['dispatchReleaseAt']).toBe('2026-05-19T12:40:00.000Z');
    expect(details['earliestScheduledFor']).toBe('2026-05-19T13:20:00.000Z');
  });

  it('accepts a slot exactly the lead after opening (08:20)', () => {
    expect(codeOf('2026-05-19T13:20:00.000Z')).toBeNull();
  });

  it('rejects 08:19, one minute short of the lead', () => {
    expect(codeOf('2026-05-19T13:19:00.000Z')).toBe('SCHEDULED_BEFORE_DISPATCH_WINDOW');
  });

  it('uses the dispensary opening time when it is narrower (10:00 open, 10:20 earliest)', () => {
    expect(codeOf('2026-05-19T15:10:00.000Z', TEN_AM_TUESDAY)).toBe(
      'SCHEDULED_BEFORE_DISPATCH_WINDOW',
    );
    expect(codeOf('2026-05-19T15:20:00.000Z', TEN_AM_TUESDAY)).toBeNull();
  });

  it('leaves a slot that is itself outside hours to the compliance engine', () => {
    // 03:00 CDT is closed; the engine's hours rule rejects it.
    expect(codeOf('2026-05-19T08:00:00.000Z')).toBeNull();
  });

  it('accepts a late slot whose release is still inside the same window', () => {
    // 01:50 CDT Wednesday belongs to Tuesday's window (closes 02:00); release 01:30.
    expect(codeOf('2026-05-20T06:50:00.000Z')).toBeNull();
  });
});
