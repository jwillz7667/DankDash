/**
 * Dispensary license rule.
 *
 * The selling dispensary must hold an unexpired MN OCM cannabis license at
 * the moment of evaluation. `licenseExpiresAt` is a calendar date (Postgres
 * `date`) and is interpreted on the dispensary's calendar (America/Chicago):
 * the license is invalid from 00:00 local time on the expiry date onward.
 * The shared helper `isLicenseValidAt` in `../calendar.ts` is the single
 * definition of that boundary; the admin dispensary-activation gate uses the
 * same helper so the two cannot disagree.
 *
 * A malformed date or time zone fails closed.
 *
 * The repository layer is the source of truth for `licenseExpiresAt`; the
 * background renewal job refreshes it from MN OCM. If the field is stale
 * beyond the renewal cadence, that is a worker outage to alert on, not
 * something this rule can detect.
 */
import { formatCalendarDate, licenseInvalidFrom, toCalendarDate } from '../calendar.js';
import type { EvaluationContext, RuleResult } from '../types.js';

export function checkLicense(ctx: EvaluationContext, now: Date): RuleResult {
  const zone = ctx.dispensary.timezone;
  const expiresOn = toCalendarDate(ctx.dispensary.licenseExpiresAt);
  const invalidFrom =
    expiresOn === null ? null : licenseInvalidFrom(ctx.dispensary.licenseExpiresAt, zone);
  if (expiresOn === null || invalidFrom === null) {
    return {
      rule: 'dispensary_license',
      passed: false,
      details: { reason: 'license_expiry_unreadable', timezone: zone, now: now.toISOString() },
    };
  }
  return {
    rule: 'dispensary_license',
    passed: now.getTime() < invalidFrom.getTime(),
    details: {
      expiresAt: formatCalendarDate(expiresOn),
      invalidFrom: invalidFrom.toISOString(),
      timezone: zone,
      now: now.toISOString(),
    },
  };
}
