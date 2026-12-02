/**
 * Dispensary license rule. `licenseExpiresAt` is a calendar date read on the
 * America/Chicago calendar (audit L-15): the license is invalid from 00:00
 * Chicago time on the expiry date.
 */
import { describe, expect, it } from 'vitest';
import { checkLicense } from '../../src/index.js';
import { makeContext, makeDispensary } from '../fixtures.js';

/** 07:00 CDT on 2026-05-18. */
const NOW = new Date('2026-05-18T12:00:00Z');

function licenseAt(licenseExpiresAt: Date | string, now: Date, timezone = 'America/Chicago') {
  return checkLicense(
    makeContext({ dispensary: makeDispensary({ licenseExpiresAt, timezone }) }),
    now,
  );
}

describe('checkLicense', () => {
  it('passes when the license expires tomorrow', () => {
    expect(licenseAt(new Date('2026-05-19T00:00:00Z'), NOW).passed).toBe(true);
    expect(licenseAt('2026-05-19', NOW).passed).toBe(true);
  });

  it('fails when the license expired yesterday', () => {
    expect(licenseAt(new Date('2026-05-17T00:00:00Z'), NOW).passed).toBe(false);
  });

  it('fails on the expiry date itself (the expiry day is not a selling day)', () => {
    expect(licenseAt('2026-05-18', NOW).passed).toBe(false);
  });

  it('flips at 00:00 Chicago on the expiry date, not at 00:00 UTC', () => {
    // 2026-05-18T04:59:59Z is 23:59:59 CDT on May 17: still valid. The old
    // UTC reading already called this expired; it also kept the license valid
    // until 19:00 CDT on May 18 if read as an instant at UTC midnight + 1 day.
    expect(licenseAt('2026-05-18', new Date('2026-05-18T04:59:59Z')).passed).toBe(true);
    expect(licenseAt('2026-05-18', new Date('2026-05-18T05:00:00Z')).passed).toBe(false);
  });

  it('uses CST (UTC-6) in winter', () => {
    expect(licenseAt('2026-01-10', new Date('2026-01-10T05:59:59Z')).passed).toBe(true);
    expect(licenseAt('2026-01-10', new Date('2026-01-10T06:00:00Z')).passed).toBe(false);
  });

  it('echoes the calendar expiry, the invalid-from instant, and now for audit', () => {
    const res = licenseAt('2026-12-31', NOW);

    expect(res.passed).toBe(true);
    expect(res.details['expiresAt']).toBe('2026-12-31');
    expect(res.details['invalidFrom']).toBe('2026-12-31T06:00:00.000Z');
    expect(res.details['timezone']).toBe('America/Chicago');
    expect(res.details['now']).toBe('2026-05-18T12:00:00.000Z');
  });

  it('fails closed on an unreadable expiry date', () => {
    const res = licenseAt('2026-13-01', NOW);
    expect(res.passed).toBe(false);
    expect(res.details['reason']).toBe('license_expiry_unreadable');
  });

  it('fails closed on an invalid time zone', () => {
    const res = licenseAt('2099-01-01', NOW, 'Not/AZone');
    expect(res.passed).toBe(false);
    expect(res.details['reason']).toBe('license_expiry_unreadable');
  });
});
