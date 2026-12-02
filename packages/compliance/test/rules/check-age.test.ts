/**
 * Age rule — every case from CLAUDE-CODE-PHASES.md §3.5, plus the calendar
 * semantics fixed for audit M-11:
 *
 *   - DOB is a calendar date and "today" is the America/Chicago calendar
 *     date, so a customer turns 21 at 00:00 Chicago time on their birthday
 *     (not at 00:00 UTC, which is 18:00/19:00 the evening before);
 *   - Feb 29 birthdays roll to Mar 1 in non-leap years;
 *   - the DOB never appears in `details` (audit L-3: details are persisted to
 *     `orders.compliance_check_payload`).
 */
import { describe, expect, it } from 'vitest';
import { checkAge } from '../../src/index.js';
import { makeContext, makeDispensary, makeUser } from '../fixtures.js';

/** 07:00 CDT on 2026-05-18. */
const NOW = new Date('2026-05-18T12:00:00Z');

function ageAt(dateOfBirth: Date | string, now: Date) {
  return checkAge(makeContext({ user: makeUser({ dateOfBirth }) }), now);
}

describe('checkAge', () => {
  it('passes for a user whose 21st birthday is today', () => {
    const res = ageAt(new Date('2005-05-18T00:00:00Z'), NOW);

    expect(res.passed).toBe(true);
    expect(res.details['age']).toBe(21);
    expect(res.details['evaluatedOn']).toBe('2026-05-18');
    expect(res.details['timezone']).toBe('America/Chicago');
  });

  it('fails for a user 20 years and 364 days old', () => {
    const res = ageAt(new Date('2005-05-19T00:00:00Z'), NOW);

    expect(res.passed).toBe(false);
    expect(res.details['age']).toBe(20);
  });

  it('accepts the YYYY-MM-DD string drizzle returns for a date column', () => {
    expect(ageAt('2005-05-18', NOW).passed).toBe(true);
    expect(ageAt('2005-05-19', NOW).passed).toBe(false);
  });

  it('reads a Date DOB by its UTC calendar fields regardless of time of day', () => {
    // A DOB stored with a stray time component is still the same calendar day.
    expect(ageAt(new Date('2005-05-18T23:59:59Z'), NOW).passed).toBe(true);
  });

  it('fails fast with dob_missing when dateOfBirth is null', () => {
    const res = checkAge(makeContext({ user: makeUser({ dateOfBirth: null }) }), NOW);

    expect(res.passed).toBe(false);
    expect(res.details['reason']).toBe('dob_missing');
  });

  it('fails closed on a malformed DOB string', () => {
    for (const bad of ['2005-02-30', '05/18/2005', '']) {
      const res = ageAt(bad, NOW);
      expect(res.passed).toBe(false);
      expect(res.details['reason']).toBe('dob_invalid');
    }
  });

  it('fails closed on an invalid Date DOB', () => {
    const res = ageAt(new Date(Number.NaN), NOW);
    expect(res.passed).toBe(false);
    expect(res.details['reason']).toBe('dob_invalid');
  });

  it('fails closed on an invalid dispensary time zone', () => {
    const res = checkAge(
      makeContext({
        user: makeUser({ dateOfBirth: '1980-01-01' }),
        dispensary: makeDispensary({ timezone: 'Not/AZone' }),
      }),
      NOW,
    );
    expect(res.passed).toBe(false);
    expect(res.details['reason']).toBe('invalid_timezone');
  });

  it('fails closed on a future DOB without echoing the DOB (Restricted data)', () => {
    const res = ageAt(new Date('2030-01-01T00:00:00Z'), NOW);

    expect(res.passed).toBe(false);
    expect(res.details['reason']).toBe('future_dob');
    expect(res.details).not.toHaveProperty('dateOfBirth');
    expect(JSON.stringify(res.details)).not.toContain('2030');
  });

  it('never includes the DOB in details on a pass or a fail', () => {
    for (const dob of ['1980-06-30', '2005-05-19']) {
      const res = ageAt(dob, NOW);
      expect(res.details).not.toHaveProperty('dateOfBirth');
      expect(JSON.stringify(res.details)).not.toContain(dob);
    }
  });

  it('passes comfortably for a clearly-adult DOB', () => {
    const res = ageAt(new Date('1980-06-30T00:00:00Z'), NOW);

    expect(res.passed).toBe(true);
    expect(res.details['age']).toBe(45);
    expect(res.details['minimum']).toBe(21);
  });
});

describe('checkAge — America/Chicago midnight boundary', () => {
  const DOB = '2005-05-18';

  it('fails at 23:59:59 CDT the evening before the 21st birthday', () => {
    // 2026-05-18T04:59:59Z = 2026-05-17 23:59:59 CDT.
    const res = ageAt(DOB, new Date('2026-05-18T04:59:59Z'));
    expect(res.passed).toBe(false);
    expect(res.details['age']).toBe(20);
    expect(res.details['evaluatedOn']).toBe('2026-05-17');
  });

  it('passes at 00:00:00 CDT on the 21st birthday', () => {
    const res = ageAt(DOB, new Date('2026-05-18T05:00:00Z'));
    expect(res.passed).toBe(true);
    expect(res.details['age']).toBe(21);
  });

  it('fails in the six-hour window where it is already the birthday in UTC (M-11)', () => {
    // 2026-05-18T00:30Z is 19:30 CDT on May 17. The old UTC-midnight reading
    // passed this; the customer is not 21 yet in Minnesota.
    expect(ageAt(DOB, new Date('2026-05-18T00:30:00Z')).passed).toBe(false);
    expect(ageAt(new Date('2005-05-18T00:00:00Z'), new Date('2026-05-18T00:30:00Z')).passed).toBe(
      false,
    );
  });

  it('uses CST (UTC-6) in winter', () => {
    const dob = '2005-01-10';
    expect(ageAt(dob, new Date('2026-01-10T05:59:59Z')).passed).toBe(false);
    expect(ageAt(dob, new Date('2026-01-10T06:00:00Z')).passed).toBe(true);
  });

  it('still passes late on the birthday evening (already the next day in UTC)', () => {
    // 2026-05-19T04:30Z = 23:30 CDT on May 18.
    const res = ageAt(DOB, new Date('2026-05-19T04:30:00Z'));
    expect(res.passed).toBe(true);
    expect(res.details['evaluatedOn']).toBe('2026-05-18');
  });
});

describe('checkAge — Feb 29 birthdays', () => {
  const LEAP_DOB = '2004-02-29';

  it('fails on Feb 28 of the non-leap 21st year', () => {
    // 2025-02-28 noon CST.
    const res = ageAt(LEAP_DOB, new Date('2025-02-28T18:00:00Z'));
    expect(res.passed).toBe(false);
    expect(res.details['age']).toBe(20);
  });

  it('fails at 23:59:59 CST on Feb 28 and passes at 00:00 CST on Mar 1', () => {
    expect(ageAt(LEAP_DOB, new Date('2025-03-01T05:59:59Z')).passed).toBe(false);
    const res = ageAt(LEAP_DOB, new Date('2025-03-01T06:00:00Z'));
    expect(res.passed).toBe(true);
    expect(res.details['age']).toBe(21);
  });

  it('ages on Feb 29 itself in a leap year', () => {
    // 2028 is a leap year: 23 on Feb 28, 24 on Feb 29.
    expect(ageAt(LEAP_DOB, new Date('2028-02-28T18:00:00Z')).details['age']).toBe(23);
    expect(ageAt(LEAP_DOB, new Date('2028-02-29T18:00:00Z')).details['age']).toBe(24);
  });

  it('treats a 2000-02-29 birthday the same way (century leap year)', () => {
    // 2021 is not a leap year: 21st birthday observed on 2021-03-01.
    expect(ageAt('2000-02-29', new Date('2021-02-28T18:00:00Z')).passed).toBe(false);
    expect(ageAt('2000-02-29', new Date('2021-03-01T18:00:00Z')).passed).toBe(true);
  });
});
