import { describe, expect, it } from 'vitest';
import { bucketByDay } from './revenue-chart.js';

describe('bucketByDay (L-15)', () => {
  it('walks Chicago calendar days, so a Chicago window yields exactly its days', () => {
    // 2026-05-14 .. 2026-05-20 Central (7 days), sent with offsets.
    const points = bucketByDay('2026-05-14T00:00:00.000-05:00', '2026-05-21T00:00:00.000-05:00', [
      // Thursday (4) in Chicago.
      { dayOfWeek: 4, hour: 21, orderCount: 3, revenueCents: 9000 },
    ]);
    expect(points.map((p) => p.date)).toEqual([
      '2026-05-14',
      '2026-05-15',
      '2026-05-16',
      '2026-05-17',
      '2026-05-18',
      '2026-05-19',
      '2026-05-20',
    ]);
    // 2026-05-14 is a Thursday in Chicago; the bucket lands on it.
    expect(points[0]?.revenueCents).toBe(9000);
    expect(points[1]?.revenueCents).toBe(0);
  });

  it('keeps one point per day across the fall-back DST transition', () => {
    const points = bucketByDay(
      '2026-10-27T00:00:00.000-05:00',
      '2026-11-03T00:00:00.000-06:00',
      [],
    );
    expect(points).toHaveLength(7);
    expect(points[points.length - 1]?.date).toBe('2026-11-02');
  });
});
