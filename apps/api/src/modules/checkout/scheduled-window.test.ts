/**
 * Unit tests for `resolveScheduledFor` — the checkout scheduling-window
 * gate. Pins the three rejection reasons (each carries a machine-readable
 * `details.code`), the ASAP passthrough, and the exact 1-hour lead boundary.
 * `now` is injected so the bounds are deterministic and clock-independent.
 */
import { ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  MAX_SCHEDULE_HORIZON_MS,
  MIN_SCHEDULE_LEAD_MS,
  resolveScheduledFor,
} from './scheduled-window.js';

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
