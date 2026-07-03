/**
 * Scheduled ("schedule for later") evaluation — verifies that when
 * `EvaluationContext.scheduledFor` is present, the time-of-sale rules
 * (hours, license) evaluate at the SCHEDULED instant while identity rules
 * (age) stay pinned to `now`.
 *
 * This is the compliance backbone of future-dated orders: an order placed
 * at 3 AM for a 10 AM delivery must pass (the sale window holds at 10 AM),
 * and an order scheduled INTO the prohibited 02:00–08:00 band must fail even
 * when it is placed mid-day.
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
  it('passes when now is outside hours but the scheduled time is inside', () => {
    // Placed at 03:00 (past the 02:00 close, before 08:00 open) for a 10:00
    // delivery the same day. The transaction moment is closed; the delivery
    // moment is open — and the delivery moment is what the statute governs.
    const now = chicagoUtc(2026, 5, 18, 3, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 18, 10, 0, CDT);

    const { evaluation, rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(true);
    expect(evaluation.passed).toBe(true);
  });

  it('fails when the scheduled time lands in the prohibited 02:00–08:00 band', () => {
    // Placed mid-day but scheduled for 03:00 the next morning — inside the
    // prohibited window. Must fail even though `now` is a legal sale time.
    const now = chicagoUtc(2026, 5, 18, 12, 0, CDT);
    const scheduledFor = chicagoUtc(2026, 5, 19, 3, 0, CDT);

    const { evaluation, rule } = hoursRule(scheduledFor, now);

    expect(rule.passed).toBe(false);
    expect(evaluation.passed).toBe(false);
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
