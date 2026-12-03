/**
 * Delivery-time sale-hours gate (audit 2026-12-02 H-4).
 *
 * Minn. Stat. § 342.27 subd. (d) limits retail sales to 8:00 AM – 2:00 AM
 * local time, and a dispensary may only narrow that window. Checkout
 * checks the hours when the order is placed (or for its scheduled slot),
 * but the sale is completed at the door. The door handoff is therefore
 * re-checked against the dispensary's EFFECTIVE window (its declared
 * hours intersected with `MN_SALES_HOURS`) at the moment the ID scan
 * would pass and again when the driver confirms delivery. Outside the
 * window the order cannot be delivered; the driver returns it to the
 * dispensary.
 *
 * Fails closed: a missing dispensary row or malformed hours JSON reads as
 * closed (the shared hours engine returns no window for bad data).
 */
import { MN_DEFAULT_TIMEZONE, MN_SALES_HOURS } from '@dankdash/compliance';
import { type Dispensary } from '@dankdash/db';
import { isOpenAt, type DispensaryHours } from '@dankdash/dispensaries';
import { ComplianceError } from '@dankdash/types';

export function isOpenForHandoff(
  dispensary: Pick<Dispensary, 'hoursJson'> | null,
  at: Date,
): boolean {
  if (dispensary === null) return false;
  return isOpenAt(dispensary.hoursJson as DispensaryHours, at, MN_DEFAULT_TIMEZONE, MN_SALES_HOURS);
}

export function assertOpenForHandoff(
  dispensary: Pick<Dispensary, 'id' | 'hoursJson'> | null,
  orderId: string,
  at: Date,
): void {
  if (isOpenForHandoff(dispensary, at)) return;
  throw new ComplianceError(
    'COMPLIANCE_HOURS_VIOLATION',
    'delivery is outside the dispensary’s legal sale hours; return the order to the dispensary',
    {
      orderId,
      dispensaryId: dispensary?.id ?? null,
      at: at.toISOString(),
      timezone: MN_DEFAULT_TIMEZONE,
    },
  );
}
