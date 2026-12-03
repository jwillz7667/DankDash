/**
 * Calendar-date helpers shared by the age rule, the license rule, and the
 * admin dispensary-activation gate.
 */
import { describe, expect, it } from 'vitest';
import {
  ageInYearsOn,
  anniversaryOf,
  compareCalendarDates,
  formatCalendarDate,
  isLicenseValidAt,
  licenseInvalidFrom,
  localCalendarDate,
  toCalendarDate,
} from '../src/index.js';

const CHI = 'America/Chicago';

describe('toCalendarDate', () => {
  it('parses YYYY-MM-DD', () => {
    expect(toCalendarDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 });
  });

  it('rejects impossible and malformed strings', () => {
    expect(toCalendarDate('2023-02-29')).toBeNull();
    expect(toCalendarDate('2026-1-1')).toBeNull();
    expect(toCalendarDate('2026-01-01T00:00:00Z')).toBeNull();
  });

  it('reads a Date by its UTC calendar fields', () => {
    expect(toCalendarDate(new Date('2026-03-08T23:30:00Z'))).toEqual({
      year: 2026,
      month: 3,
      day: 8,
    });
    expect(toCalendarDate(new Date(Number.NaN))).toBeNull();
  });
});

describe('formatCalendarDate / compareCalendarDates', () => {
  it('zero-pads', () => {
    expect(formatCalendarDate({ year: 987, month: 1, day: 2 })).toBe('0987-01-02');
  });

  it('orders by year, then month, then day', () => {
    const d = { year: 2026, month: 5, day: 18 };
    expect(compareCalendarDates(d, { ...d, year: 2025 })).toBeGreaterThan(0);
    expect(compareCalendarDates(d, { ...d, month: 6 })).toBeLessThan(0);
    expect(compareCalendarDates(d, { ...d, day: 17 })).toBeGreaterThan(0);
    expect(compareCalendarDates(d, { ...d })).toBe(0);
  });
});

describe('localCalendarDate', () => {
  it('resolves the Chicago calendar date of an instant', () => {
    expect(localCalendarDate(new Date('2026-05-18T04:59:59Z'), CHI)).toEqual({
      year: 2026,
      month: 5,
      day: 17,
    });
  });

  it('returns null for an invalid zone', () => {
    expect(localCalendarDate(new Date('2026-05-18T12:00:00Z'), 'Not/AZone')).toBeNull();
  });
});

describe('anniversaryOf / ageInYearsOn — leap-day rule', () => {
  const leap = { year: 2004, month: 2, day: 29 };

  it('rolls Feb 29 to Mar 1 in a non-leap year', () => {
    expect(anniversaryOf(leap, 21)).toEqual({ year: 2025, month: 3, day: 1 });
  });

  it('keeps Feb 29 in a leap year', () => {
    expect(anniversaryOf(leap, 24)).toEqual({ year: 2028, month: 2, day: 29 });
  });

  it('treats 2000 as a leap year and 2100 as not (Gregorian century rule)', () => {
    expect(anniversaryOf({ year: 1980, month: 2, day: 29 }, 20)).toEqual({
      year: 2000,
      month: 2,
      day: 29,
    });
    expect(anniversaryOf({ year: 2080, month: 2, day: 29 }, 20)).toEqual({
      year: 2100,
      month: 3,
      day: 1,
    });
  });

  it('does not touch ordinary birthdays', () => {
    expect(anniversaryOf({ year: 2005, month: 2, day: 28 }, 21)).toEqual({
      year: 2026,
      month: 2,
      day: 28,
    });
  });

  it('computes whole years with the same rule', () => {
    expect(ageInYearsOn(leap, { year: 2025, month: 2, day: 28 })).toBe(20);
    expect(ageInYearsOn(leap, { year: 2025, month: 3, day: 1 })).toBe(21);
  });
});

describe('licenseInvalidFrom / isLicenseValidAt', () => {
  it('is 00:00 Chicago on the expiry date (CDT and CST)', () => {
    expect(licenseInvalidFrom('2026-07-01', CHI)?.toISOString()).toBe('2026-07-01T05:00:00.000Z');
    expect(licenseInvalidFrom('2026-12-01', CHI)?.toISOString()).toBe('2026-12-01T06:00:00.000Z');
  });

  it('accepts the Date encoding of a date column', () => {
    expect(licenseInvalidFrom(new Date('2026-07-01T00:00:00Z'), CHI)?.toISOString()).toBe(
      '2026-07-01T05:00:00.000Z',
    );
  });

  it('returns null on a bad date or zone', () => {
    expect(licenseInvalidFrom('not-a-date', CHI)).toBeNull();
    expect(licenseInvalidFrom('2026-07-01', 'Not/AZone')).toBeNull();
  });

  it('is valid strictly before the invalid-from instant', () => {
    expect(isLicenseValidAt('2026-07-01', new Date('2026-07-01T04:59:59.999Z'), CHI)).toBe(true);
    expect(isLicenseValidAt('2026-07-01', new Date('2026-07-01T05:00:00.000Z'), CHI)).toBe(false);
  });

  it('fails closed on an unreadable date', () => {
    expect(isLicenseValidAt('garbage', new Date('2020-01-01T00:00:00Z'), CHI)).toBe(false);
  });
});
