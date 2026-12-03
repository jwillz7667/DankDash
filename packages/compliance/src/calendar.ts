/**
 * Calendar-date helpers for the date-granular compliance rules.
 *
 * Two inputs to the engine are calendar dates, not instants:
 *
 *   - `users.date_of_birth` (Postgres `date`)
 *   - `dispensaries.license_expires_at` (Postgres `date`)
 *
 * A calendar date has no time zone. The bug this module exists to prevent
 * is reading one as "midnight UTC" and comparing it against an instant: in
 * America/Chicago that moves every boundary by 5–6 hours (a customer would
 * pass the age gate about six hours before their 21st birthday, and a
 * license would stay valid until 18:00/19:00 on its expiry date).
 *
 * The rule here is: a calendar date is resolved against the dispensary's
 * business time zone (America/Chicago for every MN licensee) and the
 * comparison happens on local calendar dates.
 *
 * Accepted encodings (`CalendarDateInput`):
 *
 *   - `'YYYY-MM-DD'` — the string drizzle returns for a `date` column.
 *   - a `Date` — read through its UTC calendar fields. `new Date('YYYY-MM-DD')`
 *     parses to midnight UTC of that day, so the UTC fields recover the exact
 *     calendar date the column held. This is the encoding the API callers
 *     have always used, so their call sites need no change.
 *
 * A malformed string resolves to `null` and every caller fails closed on it.
 */
import { DateTime } from 'luxon';

export type CalendarDateInput = Date | string;

export interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

/**
 * Resolve a `CalendarDateInput` to its year/month/day, or `null` when the
 * input is not a real calendar date (malformed string, `2026-02-30`, an
 * invalid `Date`).
 */
export function toCalendarDate(input: CalendarDateInput): CalendarDate | null {
  if (typeof input === 'string') {
    const match = ISO_DATE.exec(input);
    if (match === null) return null;
    const candidate = {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
    };
    // Round-trip through luxon to reject impossible dates such as 02-30.
    return DateTime.fromObject(candidate, { zone: 'UTC' }).isValid ? candidate : null;
  }
  if (Number.isNaN(input.getTime())) return null;
  return {
    year: input.getUTCFullYear(),
    month: input.getUTCMonth() + 1,
    day: input.getUTCDate(),
  };
}

/** `YYYY-MM-DD` rendering for audit payloads. */
export function formatCalendarDate(date: CalendarDate): string {
  const pad = (n: number, width: number): string => n.toString().padStart(width, '0');
  return `${pad(date.year, 4)}-${pad(date.month, 2)}-${pad(date.day, 2)}`;
}

/** Negative / zero / positive like a comparator. */
export function compareCalendarDates(a: CalendarDate, b: CalendarDate): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

/**
 * The local calendar date of `instant` in `zone`, or `null` when the zone is
 * not a valid IANA name.
 */
export function localCalendarDate(instant: Date, zone: string): CalendarDate | null {
  const local = DateTime.fromJSDate(instant, { zone });
  if (!local.isValid) return null;
  return { year: local.year, month: local.month, day: local.day };
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * The calendar date on which someone born on `birth` reaches `years` years of
 * age.
 *
 * Leap-day birthdays: a person born on Feb 29 reaches a new age on Mar 1 in a
 * non-leap year. This is the conservative reading (the later of the two
 * candidate days, Feb 28 or Mar 1), so the age gate can never open early.
 */
export function anniversaryOf(birth: CalendarDate, years: number): CalendarDate {
  const year = birth.year + years;
  if (birth.month === 2 && birth.day === 29 && !isLeapYear(year)) {
    return { year, month: 3, day: 1 };
  }
  return { year, month: birth.month, day: birth.day };
}

/**
 * Whole years of age on `today` for someone born on `birth` (floor), using
 * the same leap-day rule as {@link anniversaryOf}.
 */
export function ageInYearsOn(birth: CalendarDate, today: CalendarDate): number {
  const candidate = today.year - birth.year;
  const birthdayThisYear = anniversaryOf(birth, candidate);
  return compareCalendarDates(today, birthdayThisYear) >= 0 ? candidate : candidate - 1;
}

/**
 * The instant from which a license that expires on calendar date `expiresOn`
 * is no longer valid: 00:00 on the expiry date in `zone`. Returns `null` for
 * a malformed date or an invalid zone; callers fail closed.
 *
 * The expiry date itself is NOT a valid selling day. MN OCM licenses carry an
 * expiration date, and treating that whole day as expired is the strict
 * reading: a dispensary must renew before its expiry date to keep selling.
 */
export function licenseInvalidFrom(expiresOn: CalendarDateInput, zone: string): Date | null {
  const date = toCalendarDate(expiresOn);
  if (date === null) return null;
  const start = DateTime.fromObject(date, { zone });
  if (!start.isValid) return null;
  return start.toJSDate();
}

/**
 * Whether a license expiring on `expiresOn` is valid at `at`, judged on the
 * `zone` calendar. Fails closed (returns false) on a malformed date or zone.
 *
 * This is the single helper behind the compliance engine's license rule and
 * the admin dispensary-activation gate, so the two can never disagree about
 * which day is the last valid one.
 */
export function isLicenseValidAt(expiresOn: CalendarDateInput, at: Date, zone: string): boolean {
  const invalidFrom = licenseInvalidFrom(expiresOn, zone);
  if (invalidFrom === null) return false;
  return at.getTime() < invalidFrom.getTime();
}
