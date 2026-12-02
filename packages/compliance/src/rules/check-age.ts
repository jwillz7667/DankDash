/**
 * Age rule — Minn. Stat. § 342.46.
 *
 * The buyer must be at least 21 years old at the moment of evaluation.
 *
 * Date of birth is a calendar date (Postgres `date`), so the comparison is
 * done on calendar dates in the dispensary's time zone (America/Chicago for
 * every MN licensee): a customer turns 21 at 00:00 Chicago time on their
 * 21st birthday, not at 00:00 UTC (which is 18:00/19:00 the evening before
 * in Chicago). See `../calendar.ts` for how a `Date` or `YYYY-MM-DD` string
 * is read as a calendar date.
 *
 * Leap-day birthdays: someone born on Feb 29 turns 21 on Mar 1 when their
 * 21st birthday falls in a non-leap year. This is the conservative choice
 * (the later of Feb 28 / Mar 1), so the gate never opens early.
 *
 * Failure modes in `details.reason`:
 *   - `dob_missing` — no DOB on file (pre-KYC or data corruption). Always
 *     fail; surfaced as COMPLIANCE_AGE_REQUIRED so iOS routes to KYC start.
 *   - `dob_invalid` — the stored value is not a real calendar date. Fail
 *     closed.
 *   - `invalid_timezone` — the dispensary zone is not a valid IANA name.
 *     Fail closed.
 *   - `future_dob` — DOB is after today. Treated as data corruption; fail
 *     closed.
 *   - (none) — the rule reached an age comparison; `passed` reflects whether
 *     the buyer is of age and `details.age` is their age in whole years.
 *
 * The DOB itself is never written to `details`: the evaluation is persisted
 * to `orders.compliance_check_payload`, and DOB is Restricted data (spec
 * §8.1). Ops can look the value up on the user record when investigating a
 * `future_dob` or `dob_invalid` failure.
 */
import {
  ageInYearsOn,
  compareCalendarDates,
  formatCalendarDate,
  localCalendarDate,
  toCalendarDate,
} from '../calendar.js';
import { MN_MINIMUM_AGE_YEARS } from '../constants.js';
import type { EvaluationContext, RuleResult } from '../types.js';

export function checkAge(ctx: EvaluationContext, now: Date): RuleResult {
  const rawDob = ctx.user.dateOfBirth;
  if (rawDob === null) {
    return {
      rule: 'age',
      passed: false,
      details: { reason: 'dob_missing', minimum: MN_MINIMUM_AGE_YEARS },
    };
  }

  const dob = toCalendarDate(rawDob);
  if (dob === null) {
    return {
      rule: 'age',
      passed: false,
      details: { reason: 'dob_invalid', minimum: MN_MINIMUM_AGE_YEARS },
    };
  }

  const zone = ctx.dispensary.timezone;
  const today = localCalendarDate(now, zone);
  if (today === null) {
    return {
      rule: 'age',
      passed: false,
      details: { reason: 'invalid_timezone', timezone: zone, minimum: MN_MINIMUM_AGE_YEARS },
    };
  }
  const evaluatedOn = formatCalendarDate(today);

  if (compareCalendarDates(dob, today) > 0) {
    return {
      rule: 'age',
      passed: false,
      details: { reason: 'future_dob', evaluatedOn, minimum: MN_MINIMUM_AGE_YEARS },
    };
  }

  const age = ageInYearsOn(dob, today);
  return {
    rule: 'age',
    passed: age >= MN_MINIMUM_AGE_YEARS,
    details: { age, minimum: MN_MINIMUM_AGE_YEARS, evaluatedOn, timezone: zone },
  };
}
