/**
 * Scheduled ("schedule for later") evaluation — verifies that when
 * `EvaluationContext.scheduledFor` is present, sale hours are checked at
 * BOTH placement (`now`) and fulfillment (`scheduledFor`), license validity
 * at the scheduled instant, and identity rules (age) stay pinned to `now`.
 *
 * Audit H-4: an order placed at 3 AM for a 10 AM delivery must FAIL (the
 * customer is charged at 3 AM and the spec calls hours an order-creation
 * guard), and an order scheduled INTO the prohibited 02:00–08:00 band must
 * fail even when it is placed mid-day.
 *
 * DST is exercised at both America/Chicago transitions using the same
 * `chicagoUtc` convention as check-hours.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { evaluateCart, type DispensaryHours } from '../src/index.js';
import { makeContext, makeDispensary, makeUser } from './fixtures.js';

/** Build a UTC Date corresponding to the given wall clock in America/Chicago. */
function chicagoUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  offsetHours: number,
): Date {
  return new Date(Date.UTC(year, month - 1, day, hour + offsetHours, minute, 0, 0));
}

/** DST = America/Chicago CDT offset (UTC+5). */
const CDT = 5;
/** Non-DST = America/Chicago CST offset (UTC+6). */
const CST = 6;

const HOURS_8_TO_26: DispensaryHours = {
  mon: { open: '08:00', close: '26:00' },
  tue: { open: '08:00', close: '26:00' },
  wed: { open: '08:00', close: '26:00' },
  thu: { open: '08:00', close: '26:00' },
  fri: { open: '08:00', close: '26:00' },
  sat: { open: '08:00', close: '26:00' },
  sun: { open: '08:00', close: '26:00' },
};

function hoursRule(scheduledFor: Date, now: Date, hoursJson: DispensaryHours = HOURS_8_TO_26) {
  const evaluation = evaluateCart(
    makeContext({ dispensary: makeDispensary({ hoursJson }), now, scheduledFor }),
  );
  const rule = evaluation.rules.find((r) => r.rule === 'hours');
  if (rule === undefined) throw new Error('hours rule missing from evaluation');
  return { evaluation, rule };
}

describe('evaluateCart — scheduled sale window', () => {
  it('fails when now is outside hours even though the scheduled time is inside (H-4)', () => {
    // Placed at 03:00 (past the 02:00 close, before 08:00 open) for a 10:00
    // delivery the same day. The customer is charged at placement, and the
    // spec treats sale hours as an order-creation guard, so the strict
    // reading rejects it.
    const now = chicagoUtc(2026, 5, 18, 3, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 18, 10, 0, CDT);

    const { evaluation, rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(false);
    expect(evaluation.passed).toBe(false);
    expect(rule.details['failedAt']).toEqual(['placement']);
    expect(rule.details['placement']).toEqual(expect.objectContaining({ passed: false }));
  });

  it('passes when both placement and the scheduled time are inside hours', () => {
    const now = chicagoUtc(2026, 5, 18, 21, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 19, 10, 0, CDT);

    const { evaluation, rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(true);
    expect(evaluation.passed).toBe(true);
    expect(rule.details['failedAt']).toEqual([]);
    // Top-level details describe the fulfillment instant.
    expect(rule.details['localNow']).toBe('2026-05-19T10:00:00.000-05:00');
    expect(rule.details['placement']).toEqual(
      expect.objectContaining({ passed: true, localNow: '2026-05-18T21:00:00.000-05:00' }),
    );
  });

  it('reports both instants when both are outside hours', () => {
    const now = chicagoUtc(2026, 5, 18, 3, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 19, 4, 0, CDT);

    const { rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(false);
    expect(rule.details['failedAt']).toEqual(['placement', 'fulfillment']);
  });

  it('fails when the scheduled time lands in the prohibited 02:00–08:00 band', () => {
    // Placed mid-day but scheduled for 03:00 the next morning — inside the
    // prohibited window. Must fail even though `now` is a legal sale time.
    const now = chicagoUtc(2026, 5, 18, 12, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 19, 3, 0, CDT);

    const { evaluation, rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(false);
    expect(evaluation.passed).toBe(false);
    expect(rule.details['failedAt']).toEqual(['fulfillment']);
  });

  it('respects a dispensary that narrows its hours at the scheduled time', () => {
    // Dispensary closes at 21:00 Monday. A 22:00 scheduled slot must fail
    // even though the state cap alone would allow it.
    const hours: DispensaryHours = { ...HOURS_8_TO_26, mon: { open: '09:00', close: '21:00' } };
    const now = chicagoUtc(2026, 5, 18, 10, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 18, 22, 0, CDT);

    const { rule } = hoursRule(scheduledFor, now, hours);

    expect(rule.passed).toBe(false);
  });

  it('evaluatedAt reflects the real placement time, not the scheduled time', () => {
    const now = chicagoUtc(2026, 5, 18, 12, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 20, 12, 0, CDT);

    const { evaluation } = hoursRule(scheduledFor, now);

    expect(evaluation.evaluatedAt).toBe(now.toISOString());
  });

  it('collapses to now when scheduledFor is omitted (ASAP order, unchanged behavior)', () => {
    const now = chicagoUtc(2026, 5, 18, 3, 0, CDT);
    const evaluation = evaluateCart(
      makeContext({ dispensary: makeDispensary({ hoursJson: HOURS_8_TO_26 }), now }),
    );
    const rule = evaluation.rules.find((r) => r.rule === 'hours');

    expect(rule?.passed).toBe(false); // 03:00 is closed for an ASAP order
  });
});

describe('evaluateCart — scheduled license validity', () => {
  it('fails when the dispensary license expires before the scheduled delivery', () => {
    const now = chicagoUtc(2026, 5, 18, 12, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 22, 12, 0, CDT);
    // License valid now, but lapses two days before the scheduled slot.
    const licenseExpiresAt = chicagoUtc(2026, 5, 20, 0, 0, CDT);

    const evaluation = evaluateCart(
      makeContext({
        dispensary: makeDispensary({ hoursJson: HOURS_8_TO_26, licenseExpiresAt }),
        now,
        scheduledFor,
      }),
    );
    const license = evaluation.rules.find((r) => r.rule === 'dispensary_license');

    expect(license?.passed).toBe(false);
    expect(evaluation.passed).toBe(false);
  });
});

describe('evaluateCart — license checked at the later of now and scheduledFor', () => {
  it('fails when the scheduled slot falls on the license expiry date', () => {
    const now = chicagoUtc(2026, 5, 18, 12, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 20, 9, 0, CDT);

    const evaluation = evaluateCart(
      makeContext({
        dispensary: makeDispensary({ hoursJson: HOURS_8_TO_26, licenseExpiresAt: '2026-05-20' }),
        now,
        scheduledFor,
      }),
    );
    const license = evaluation.rules.find((r) => r.rule === 'dispensary_license');

    expect(license?.passed).toBe(false);
  });

  it('falls back to now if a caller passes a scheduledFor in the past', () => {
    const now = chicagoUtc(2026, 5, 20, 12, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 19, 12, 0, CDT);

    const evaluation = evaluateCart(
      makeContext({
        dispensary: makeDispensary({ hoursJson: HOURS_8_TO_26, licenseExpiresAt: '2026-05-20' }),
        now,
        scheduledFor,
      }),
    );
    const license = evaluation.rules.find((r) => r.rule === 'dispensary_license');

    expect(license?.passed).toBe(false);
    expect(license?.details['now']).toBe(now.toISOString());
  });
});

describe('evaluateCart — age stays pinned to now for scheduled orders', () => {
  it('fails age at now even when the customer turns 21 before the scheduled slot', () => {
    const now = chicagoUtc(2026, 5, 18, 12, 0, CDT);
    // Customer turns 21 the day after `now`; scheduled a week out (post-21).
    const dateOfBirth = new Date('2005-05-19T00:00:00Z');
    const scheduledFor = chicagoUtc(2026, 5, 25, 12, 0, CDT);

    const evaluation = evaluateCart(
      makeContext({
        user: makeUser({ dateOfBirth }),
        dispensary: makeDispensary({ hoursJson: HOURS_8_TO_26 }),
        now,
        scheduledFor,
      }),
    );
    const age = evaluation.rules.find((r) => r.rule === 'age');

    expect(age?.passed).toBe(false);
    expect(evaluation.passed).toBe(false);
  });
});

describe('evaluateCart — scheduled window across DST transitions', () => {
  it('passes a noon slot scheduled on spring-forward Sunday', () => {
    // Placed the prior night (pre-jump CST); delivery at noon CDT.
    const now = chicagoUtc(2026, 3, 7, 23, 0, CST);
    const scheduledFor = chicagoUtc(2026, 3, 8, 12, 0, CDT);

    const { rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(true);
  });

  it('fails a 04:30 slot scheduled on spring-forward Sunday (prohibited band)', () => {
    const now = chicagoUtc(2026, 3, 7, 23, 0, CST);
    // 04:30 CDT Sunday = between yesterday close (02:00) and today open (08:00).
    const scheduledFor = new Date('2026-03-08T09:30:00Z');

    const { rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(false);
  });

  it('passes a noon slot scheduled on fall-back Sunday', () => {
    const now = chicagoUtc(2026, 10, 31, 23, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 11, 1, 12, 0, CST);

    const { rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(true);
  });
});
