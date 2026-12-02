import { describe, expect, it } from 'vitest';
import { presetWindow, resolveWindowFromSearchParams } from './window.js';

describe('resolveWindowFromSearchParams', () => {
  it('falls back to a 7-day window when no params are present', () => {
    const now = new Date('2026-05-20T12:34:56.789Z');
    const { from, to } = resolveWindowFromSearchParams({}, now);
    // `to` is tomorrow's Chicago midnight so the partial day is included.
    expect(to).toBe('2026-05-21T00:00:00.000-05:00');
    // `from` is 7 days back from `to`.
    expect(from).toBe('2026-05-14T00:00:00.000-05:00');
  });

  it('returns the URL window when valid ISO timestamps are supplied', () => {
    const now = new Date('2026-05-20T12:00:00.000Z');
    const { from, to } = resolveWindowFromSearchParams(
      { from: '2026-04-01T00:00:00.000Z', to: '2026-05-01T00:00:00.000Z' },
      now,
    );
    expect(from).toBe('2026-04-01T00:00:00.000Z');
    expect(to).toBe('2026-05-01T00:00:00.000Z');
  });

  it('falls back to the default window when from is not ISO-Z', () => {
    const now = new Date('2026-05-20T12:00:00.000Z');
    const { from, to } = resolveWindowFromSearchParams(
      { from: 'not-a-date', to: '2026-05-01T00:00:00.000Z' },
      now,
    );
    expect(to).toBe('2026-05-21T00:00:00.000-05:00');
    expect(from).toBe('2026-05-14T00:00:00.000-05:00');
  });

  it('ignores array-form params (Next.js shape)', () => {
    const now = new Date('2026-05-20T12:00:00.000Z');
    const { from, to } = resolveWindowFromSearchParams(
      { from: ['2026-05-01T00:00:00.000Z'], to: '2026-05-10T00:00:00.000Z' },
      now,
    );
    // from was an array, so falls back to the default window
    expect(from).toBe('2026-05-14T00:00:00.000-05:00');
    expect(to).toBe('2026-05-21T00:00:00.000-05:00');
  });
});

describe('presetWindow (L-15, America/Chicago)', () => {
  it('treats 9 PM Central as still "today" even though it is tomorrow in UTC', () => {
    // 2026-07-15 21:00 CDT == 2026-07-16 02:00 UTC.
    const now = new Date('2026-07-16T02:00:00.000Z');
    expect(presetWindow(1, now)).toEqual({
      from: '2026-07-15T00:00:00.000-05:00',
      to: '2026-07-16T00:00:00.000-05:00',
    });
  });

  it('uses the CST offset in winter', () => {
    const now = new Date('2026-01-10T18:00:00.000Z');
    expect(presetWindow(1, now)).toEqual({
      from: '2026-01-10T00:00:00.000-06:00',
      to: '2026-01-11T00:00:00.000-06:00',
    });
  });

  it('spans a spring-forward transition by calendar days, not 24h blocks', () => {
    // DST starts 2026-03-08 in Chicago. Today is 2026-03-10.
    const now = new Date('2026-03-10T15:00:00.000Z');
    const { from, to } = presetWindow(7, now);
    expect(from).toBe('2026-03-04T00:00:00.000-06:00');
    expect(to).toBe('2026-03-11T00:00:00.000-05:00');
    expect(Date.parse(to) - Date.parse(from)).toBe((7 * 24 - 1) * 60 * 60 * 1000);
  });

  it('spans a fall-back transition by calendar days', () => {
    // DST ends 2026-11-01 in Chicago. Today is 2026-11-02.
    const now = new Date('2026-11-02T18:00:00.000Z');
    const { from, to } = presetWindow(7, now);
    expect(from).toBe('2026-10-27T00:00:00.000-05:00');
    expect(to).toBe('2026-11-03T00:00:00.000-06:00');
    expect(Date.parse(to) - Date.parse(from)).toBe((7 * 24 + 1) * 60 * 60 * 1000);
  });
});
