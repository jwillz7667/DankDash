/**
 * Driver eligibility checks shared by shift start, offer accept and
 * open-pool claim (audit 2026-12-02 L-1, L-2).
 *
 *   - Insurance (L-2): a driver must have an insurance expiry on file and
 *     it must not be in the past. `insurance_expires_at` is a calendar date
 *     on the policy, so it is compared with TODAY IN AMERICA/CHICAGO (the
 *     policy is in force through the end of its expiry day locally), not
 *     the UTC date, which flips to tomorrow at 6-7 PM local time. A missing
 *     date fails closed. Checked at shift start AND again at accept / claim,
 *     so a policy that lapses mid-shift stops new assignments.
 *
 *   - Claim proximity (L-1): an open-pool claim re-checks, inside the claim
 *     transaction, that the pickup is within the dispatch radius of the
 *     driver's stored position and that the position is recent. The board
 *     only lists in-range orders, but the claim endpoint accepts any order
 *     id, so the board's filter is not a guard.
 */
import { MN_DEFAULT_TIMEZONE } from '@dankdash/compliance';
import { type Driver } from '@dankdash/db';
import { DriverError } from '@dankdash/types';
import { DateTime } from 'luxon';

/**
 * How old a driver's stored position may be for an open-pool claim. Online
 * drivers report every 30 s while idle (spec §5.2 background behaviour);
 * five minutes tolerates iOS background throttling and a dead zone while
 * still refusing a position from a previous trip.
 */
export const CLAIM_LOCATION_MAX_AGE_MS = 5 * 60 * 1000;

export function assertInsuranceCurrent(
  driver: Pick<Driver, 'id' | 'insuranceExpiresAt'>,
  now: Date,
): void {
  if (driver.insuranceExpiresAt === null) {
    throw new DriverError('DRIVER_INSURANCE_MISSING', 'no insurance expiry is on file', {
      driverId: driver.id,
    });
  }
  const local = DateTime.fromJSDate(now, { zone: MN_DEFAULT_TIMEZONE });
  const today = local.isValid ? local.toISODate() : null;
  if (today === null || driver.insuranceExpiresAt < today) {
    throw new DriverError('DRIVER_INSURANCE_EXPIRED', 'driver insurance has lapsed', {
      driverId: driver.id,
      insuranceExpiresAt: driver.insuranceExpiresAt,
    });
  }
}

export function assertClaimProximity(
  input: {
    readonly driverId: string;
    readonly orderId: string;
    readonly withinRadius: boolean;
    readonly locationUpdatedAt: Date | null;
  },
  now: Date,
): void {
  if (
    input.locationUpdatedAt === null ||
    now.getTime() - input.locationUpdatedAt.getTime() > CLAIM_LOCATION_MAX_AGE_MS
  ) {
    throw new DriverError(
      'DRIVER_LOCATION_STALE',
      'your location is out of date; reconnect and try again',
      {
        driverId: input.driverId,
        orderId: input.orderId,
        locationUpdatedAt: input.locationUpdatedAt?.toISOString() ?? null,
      },
    );
  }
  if (!input.withinRadius) {
    throw new DriverError('DRIVER_OUT_OF_RANGE', 'this pickup is outside your dispatch radius', {
      driverId: input.driverId,
      orderId: input.orderId,
    });
  }
}

/**
 * Coordinate precision on the open-pool board before a driver is assigned:
 * two decimal places (~1.1 km of latitude), enough to judge the trip,
 * not enough to identify the customer's building.
 */
export function blurCoordinate(value: number): number {
  return Math.round(value * 100) / 100;
}
