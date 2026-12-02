/**
 * Backoff schedule for the Metrc reporting worker.
 *
 * Spec `DankDash-Technical-Spec.md` §7.2: "Failures retry with
 * exponential backoff up to 24 hours; persistent failures escalate to
 * admin email." The ladder below is 1m / 5m / 15m / 1h / 3h / 6h / 12h:
 * seven retries, eight attempts, and the cumulative delay is 22h21m, so
 * the last attempt lands inside the 24h budget (audit L-6; the previous
 * 1m/5m/15m/1h/6h/24h ladder ran to about 31h). After that the row goes
 * terminal `failed` and the worker escalates it.
 *
 * The schedule is encoded as an array of millisecond delays indexed by
 * `retryCount` — when the worker observes a row with `retryCount = N`
 * and the attempt fails transiently, the next attempt is scheduled at
 * `now + RETRY_DELAYS_MS[N]`. When `N` is out of bounds the worker
 * terminates the row.
 */
import { ValidationError } from '@dankdash/types';

const ONE_MINUTE = 60_000;
const ONE_HOUR = 60 * ONE_MINUTE;

/** Spec §7.2 retry budget. The cumulative ladder must stay under it. */
export const RETRY_BUDGET_MS = 24 * ONE_HOUR;

export const RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  1 * ONE_MINUTE, // attempt 1 failed → wait 1m for attempt 2
  5 * ONE_MINUTE, // attempt 2 failed → wait 5m
  15 * ONE_MINUTE, // attempt 3 failed → wait 15m
  1 * ONE_HOUR, // attempt 4 failed → wait 1h
  3 * ONE_HOUR, // attempt 5 failed → wait 3h
  6 * ONE_HOUR, // attempt 6 failed → wait 6h
  12 * ONE_HOUR, // attempt 7 failed → wait 12h (final retry before terminal)
]);

export const MAX_RETRY_ATTEMPTS = RETRY_DELAYS_MS.length;

/**
 * Returns the next attempt time, or `null` when the row has exhausted
 * its backoff budget and the caller should terminate it.
 *
 * `retryCount` is the row's PRE-FAILURE count — the number of attempts
 * that have already failed. A fresh row reaches the worker with
 * `retryCount = 0`; if that first attempt fails transiently we pass `0`
 * here and get back `now + 1m`.
 */
export function nextRetryAt(now: Date, retryCount: number): Date | null {
  if (!Number.isInteger(retryCount) || retryCount < 0) {
    throw new ValidationError(
      `nextRetryAt: retryCount must be a non-negative integer, got ${String(retryCount)}`,
      { retryCount },
    );
  }
  const delay = RETRY_DELAYS_MS[retryCount];
  if (delay === undefined) return null;
  return new Date(now.getTime() + delay);
}
