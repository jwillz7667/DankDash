import { describe, expect, it } from 'vitest';
import { computeScheduleSlots } from './schedule-slots.js';

const HOUR_MS = 60 * 60 * 1000;

/** Central-time hour (0–23) of an instant, read the same way the helper does. */
function centralHour(iso: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  return Number(parts.find((p) => p.type === 'hour')?.value ?? '');
}

describe('computeScheduleSlots', () => {
  // 2026-07-02T18:00:00Z → 1:00 PM America/Chicago (CDT, −5).
  const now = new Date('2026-07-02T18:00:00.000Z');

  it('offers slots that are all at least 1h and at most 7d ahead', () => {
    const slots = computeScheduleSlots(now);

    expect(slots.length).toBeGreaterThan(0);
    for (const slot of slots) {
      const delta = new Date(slot.iso).getTime() - now.getTime();
      expect(delta).toBeGreaterThanOrEqual(HOUR_MS);
      expect(delta).toBeLessThanOrEqual(7 * 24 * HOUR_MS);
    }
  });

  it('only offers top-of-hour instants inside the 8am–2am Central legal band', () => {
    for (const slot of computeScheduleSlots(now)) {
      const hour = centralHour(slot.iso);
      expect(hour >= 8 || hour <= 1).toBe(true);
      expect(new Date(slot.iso).getUTCMinutes()).toBe(0);
    }
  });

  it('returns slots sorted ascending by instant', () => {
    const times = computeScheduleSlots(now).map((s) => new Date(s.iso).getTime());
    const sorted = [...times].sort((a, b) => a - b);
    expect(times).toEqual(sorted);
  });

  it('labels every slot as Today or Tomorrow in Central time', () => {
    for (const slot of computeScheduleSlots(now)) {
      expect(slot.label).toMatch(/^(Today|Tomorrow) \d{1,2}:\d{2} (AM|PM)$/);
    }
    // 1:00 PM Central + 1h → first slot is 2:00 PM today.
    expect(computeScheduleSlots(now)[0]?.label).toBe('Today 2:00 PM');
  });

  it('skips the closed overnight window and opens at 8:00 AM', () => {
    // 2026-07-02T09:00:00Z → 4:00 AM Central (store closed until 8:00 AM).
    const overnight = new Date('2026-07-02T09:00:00.000Z');
    const slots = computeScheduleSlots(overnight);
    expect(slots[0]?.label).toBe('Today 8:00 AM');
  });

  it('is deterministic for a given now', () => {
    expect(computeScheduleSlots(now)).toEqual(computeScheduleSlots(now));
  });
});
