/**
 * Scheduled-checkout window bounds.
 *
 * The DTO guarantees `scheduledFor` (when present) is a well-formed ISO-8601
 * instant. This module owns the *business* bounds that are not the compliance
 * engine's concern: a scheduled slot must be far enough out to prep + dispatch
 * (≥ 1h) and not so far that it is speculative (≤ 7d). Whether the slot falls
 * inside legal sale hours / the dispensary's open hours is decided separately
 * by the compliance engine (it checks hours at both placement and the
 * scheduled instant).
 *
 * One hours-related bound does live here (audit H-4): a scheduled order is
 * released to dispatch SCHEDULED_DISPATCH_LEAD_MINUTES before its slot
 * (`@dankdash/orders` scheduling). An 08:00 slot would therefore start the
 * delivery at 07:40, inside the statutory 02:00–08:00 prohibition, so
 * {@link assertScheduledDispatchWithinHours} requires the release instant to
 * be inside the same open window as the slot — i.e. the slot must be at least
 * the lead after the window opens.
 *
 * Kept as a pure function (no NestJS, no clock of its own — `now` is injected)
 * so it is trivially unit-testable and the checkout service can call it inside
 * the transaction against the same `now` it uses for everything else.
 */
import { MN_SALES_HOURS } from '@dankdash/compliance';
import { isOpenAt, nextOpenAt, type DispensaryHours } from '@dankdash/dispensaries';
import { SCHEDULED_DISPATCH_LEAD_MINUTES, scheduledDispatchReleaseAt } from '@dankdash/orders';
import { ValidationError } from '@dankdash/types';

/** Minimum lead: an order can be scheduled no sooner than 1 hour out. */
export const MIN_SCHEDULE_LEAD_MS = 60 * 60 * 1000;

/** Maximum horizon: an order can be scheduled no further than 7 days out. */
export const MAX_SCHEDULE_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Resolve the checkout body's optional `scheduledFor` into a `Date` (or
 * `null` for an ASAP order), validating the lead/horizon bounds against
 * `now`. Throws `ValidationError` (HTTP 422) on an out-of-bounds slot with a
 * machine-readable `code` in `details` so the client can distinguish the
 * three rejection reasons.
 */
export function resolveScheduledFor(raw: string | undefined, now: Date): Date | null {
  if (raw === undefined) return null;

  const scheduledFor = new Date(raw);
  if (Number.isNaN(scheduledFor.getTime())) {
    // Defensive: the DTO already rejects non-datetime strings. Reaching here
    // means a caller bypassed the schema — fail closed rather than persist junk.
    throw new ValidationError('scheduledFor is not a valid timestamp', { scheduledFor: raw });
  }

  const leadMs = scheduledFor.getTime() - now.getTime();
  if (leadMs < MIN_SCHEDULE_LEAD_MS) {
    throw new ValidationError('scheduledFor must be at least 1 hour in the future', {
      code: 'SCHEDULED_TOO_SOON',
      scheduledFor: scheduledFor.toISOString(),
      minLeadMs: MIN_SCHEDULE_LEAD_MS,
    });
  }
  if (leadMs > MAX_SCHEDULE_HORIZON_MS) {
    throw new ValidationError('scheduledFor must be within 7 days', {
      code: 'SCHEDULED_TOO_FAR',
      scheduledFor: scheduledFor.toISOString(),
      maxHorizonMs: MAX_SCHEDULE_HORIZON_MS,
    });
  }
  return scheduledFor;
}

/**
 * Reject a scheduled slot whose dispatch release (`scheduledFor - lead`)
 * would fall outside the open window that contains the slot. No-op for an
 * ASAP order (`null`) and for a slot that is itself outside hours: the
 * compliance engine's hours rule rejects that one with its own error.
 *
 * Windows are the dispensary's declared hours intersected with the MN state
 * cap (MN_SALES_HOURS), the same arithmetic the compliance hours rule uses.
 * Consecutive windows are separated by the statutory 02:00–08:00 closure,
 * which is longer than the lead, so "release instant is open" is equivalent
 * to "release instant is in the slot's own window".
 */
export function assertScheduledDispatchWithinHours(
  scheduledFor: Date | null,
  hours: DispensaryHours,
  timezone: string,
): void {
  if (scheduledFor === null) return;
  if (!isOpenAt(hours, scheduledFor, timezone, MN_SALES_HOURS)) return;
  const releaseAt = scheduledDispatchReleaseAt(scheduledFor);
  if (isOpenAt(hours, releaseAt, timezone, MN_SALES_HOURS)) return;

  const opensAt = nextOpenAt(hours, releaseAt, timezone, MN_SALES_HOURS);
  throw new ValidationError(
    `scheduledFor must be at least ${SCHEDULED_DISPATCH_LEAD_MINUTES.toString()} minutes after the dispensary opens`,
    {
      code: 'SCHEDULED_BEFORE_DISPATCH_WINDOW',
      scheduledFor: scheduledFor.toISOString(),
      dispatchReleaseAt: releaseAt.toISOString(),
      leadMinutes: SCHEDULED_DISPATCH_LEAD_MINUTES,
      ...(opensAt === null
        ? {}
        : {
            earliestScheduledFor: new Date(
              opensAt.getTime() + (scheduledFor.getTime() - releaseAt.getTime()),
            ).toISOString(),
          }),
    },
  );
}
