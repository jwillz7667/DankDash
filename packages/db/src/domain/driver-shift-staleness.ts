/**
 * Stale-shift staleness rule — shared by the API self-healing `shift/start`
 * path and the workers' auto-expiry cron so both agree on exactly when an
 * open `driver_shifts` row counts as abandoned.
 *
 * A driver goes online (opens a shift) and the app then pings location every
 * ~30s while idle / ~1Hz on a delivery. `drivers.current_location_updated_at`
 * is the freshness signal: if it has not advanced within
 * `STALE_SHIFT_INACTIVITY_MS`, the app is not running and the shift is
 * abandoned — the DoorDash "auto end dash" model. We fall back to the shift's
 * `started_at` when no location has ever been recorded so a just-opened shift
 * is never treated as stale before its first ping lands (the API seeds the
 * location at shift start, so this is a defensive floor, not the common case).
 *
 * Staleness is purely about activity recency. Whether a driver is mid-delivery
 * (which must NEVER be auto-ended) is a separate eligibility concern enforced
 * at the query/transaction layer, not here.
 */

/**
 * Inactivity window after which an open shift with no fresh location ping is
 * considered abandoned. 45 minutes: comfortably longer than the app's 90s
 * heartbeat and 30s idle-location cadence (so a live-but-quiet driver is never
 * caught), short enough that a force-quit driver frees their `online` slot
 * within the hour instead of lingering forever.
 */
export const STALE_SHIFT_INACTIVITY_MS = 45 * 60 * 1000;

export interface ShiftActivitySnapshot {
  /** `driver_shifts.started_at`. */
  readonly startedAt: Date;
  /** `drivers.current_location_updated_at` — null when no ping ever landed. */
  readonly currentLocationUpdatedAt: Date | null;
}

/**
 * The most recent moment the shift showed any activity — the last location
 * ping, or the shift's own start when nothing has been reported yet.
 */
export function shiftLastActivityAt(snapshot: ShiftActivitySnapshot): Date {
  return snapshot.currentLocationUpdatedAt ?? snapshot.startedAt;
}

/**
 * True when the shift's last activity predates `now - thresholdMs`. Pure and
 * deterministic — the caller supplies `now` so the same evaluation runs
 * identically in the API tx and the worker tick.
 */
export function isDriverShiftStale(
  snapshot: ShiftActivitySnapshot,
  now: Date,
  thresholdMs: number = STALE_SHIFT_INACTIVITY_MS,
): boolean {
  return shiftLastActivityAt(snapshot).getTime() < now.getTime() - thresholdMs;
}
