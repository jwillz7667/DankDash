/**
 * Scheduled-dispatch timing — the pure rules that decide WHEN a future-dated
 * ("schedule for later") order is released from its parked `ready_for_pickup`
 * state into `awaiting_driver` so dispatch can begin.
 *
 * Lives in `@dankdash/orders` (framework-free) because two independent
 * callers must agree on the exact threshold:
 *   - the API's `OrderDispatchQueueListener`, which decides at the moment an
 *     order becomes `ready_for_pickup` whether to auto-dispatch now or park
 *     it for the release worker; and
 *   - the workers' scheduled-release job, which scans parked orders and
 *     fires `DISPATCH_QUEUE` once they come due.
 *
 * A single source of truth keeps the two from disagreeing (which would
 * either double-dispatch or strand an order).
 */

/**
 * Prep/dispatch lead applied ahead of the scheduled delivery target. The
 * order is released to dispatch this many minutes before `scheduled_for` so
 * a driver can be sourced, arrive at the dispensary, and complete the drive
 * to hit the window.
 *
 * A flat constant (not a per-dispensary column) is deliberate: the schema
 * carries no prep-time concept today, and 20 minutes is a safe default that
 * a dispensary can absorb. When per-dispensary prep times land, thread the
 * value in here rather than scattering a second constant.
 */
export const SCHEDULED_DISPATCH_LEAD_MINUTES = 20;

export const SCHEDULED_DISPATCH_LEAD_MS = SCHEDULED_DISPATCH_LEAD_MINUTES * 60 * 1000;

/**
 * The instant at which a scheduled order should be released to dispatch:
 * `scheduled_for - lead`.
 */
export function scheduledDispatchReleaseAt(scheduledFor: Date): Date {
  return new Date(scheduledFor.getTime() - SCHEDULED_DISPATCH_LEAD_MS);
}

/**
 * Is a scheduled order due to be released to dispatch at `now`? True once
 * `now` reaches `scheduled_for - lead`. Callers pass `scheduledFor = null`
 * for ASAP orders, which are always "due" (dispatch immediately).
 */
export function isScheduledDispatchDue(scheduledFor: Date | null, now: Date): boolean {
  if (scheduledFor === null) return true;
  return now.getTime() >= scheduledDispatchReleaseAt(scheduledFor).getTime();
}
