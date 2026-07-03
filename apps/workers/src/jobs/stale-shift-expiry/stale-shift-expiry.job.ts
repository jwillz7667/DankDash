/**
 * Auto-expire abandoned driver shifts — the DoorDash "auto end dash" model.
 *
 * A driver taps "Go Online" (opens a `driver_shifts` row, status → `online`)
 * and the app then reports location every ~30s idle / ~1Hz on a delivery. If
 * the app is force-quit or loses connectivity, the shift stays open forever
 * and the driver's status never returns to `offline` — which wedged them out
 * of ever going online again before the self-healing `shift/start` + this job
 * existed (`POST /v1/driver/shift/start` requires a clean `offline` start).
 *
 * This tick finds open shifts whose driver has gone quiet past
 * `STALE_SHIFT_INACTIVITY_MS` and is NOT mid-delivery, closes each one, drops
 * the driver to `offline`, and fans a `driver:shift_ended` realtime event so a
 * still-open app flips its UI back to offline without waiting for the next
 * `GET /v1/driver/me`.
 *
 * Safety:
 *   - The candidate scan (`findStaleOpenShifts`) is lock-free; the per-shift
 *     close (`expireStaleShift`) re-validates staleness + delivery-freedom
 *     under a `FOR UPDATE` lock, so a driver who pings between the two is left
 *     alone (the close returns null — counted as `healed`, not `ended`).
 *   - A driver on an active delivery is filtered out of the scan AND re-checked
 *     under the lock — an in-flight order is never orphaned.
 *   - Per-shift failures are isolated: one wedged row can't abort the batch.
 */
import { type Logger } from '@dankdash/config';
import {
  STALE_SHIFT_INACTIVITY_MS,
  type DriverShiftsRepository,
  type ExpiredStaleShift,
} from '@dankdash/db';
import { type PublishRealtimeEventInput } from '@dankdash/realtime-events';
import { uuidv7 } from 'uuidv7';

export interface StaleShiftExpiryJobDeps {
  readonly driverShifts: DriverShiftsRepository;
  readonly logger: Logger;
  /**
   * Publishes one `driver:shift_ended` envelope per auto-ended shift so the
   * driver's app flips to offline immediately. Wraps `publishRealtimeEvent`
   * at the composition root (the job stays Redis-free for tests). Optional:
   * when omitted the DB close still happens and the driver picks up the
   * authoritative `offline` status on next launch / `GET /v1/driver/me`.
   */
  readonly publish?: (input: PublishRealtimeEventInput) => Promise<string>;
  /** Test seam — defaults to uuidv7 in production wiring. */
  readonly idGen?: () => string;
  /** Inactivity window; defaults to the shared {@link STALE_SHIFT_INACTIVITY_MS}. */
  readonly thresholdMs?: number;
}

export interface StaleShiftExpiryJobInput {
  readonly now: Date;
  readonly deps: StaleShiftExpiryJobDeps;
}

export interface StaleShiftExpiryJobSummary {
  /** Open shifts the scan flagged as candidates. */
  readonly considered: number;
  /** Shifts actually closed + drivers dropped to offline. */
  readonly ended: number;
  /** Candidates that self-healed under the lock (driver came back / took a job). */
  readonly healed: number;
  /** Per-shift failures — never blocks the rest of the batch. */
  readonly errors: number;
}

export async function runStaleShiftExpiryJob(
  input: StaleShiftExpiryJobInput,
): Promise<StaleShiftExpiryJobSummary> {
  const { now, deps } = input;
  const thresholdMs = deps.thresholdMs ?? STALE_SHIFT_INACTIVITY_MS;
  const candidates = await deps.driverShifts.findStaleOpenShifts(now, thresholdMs);

  let ended = 0;
  let healed = 0;
  let errors = 0;

  for (const candidate of candidates) {
    try {
      const expired = await deps.driverShifts.expireStaleShift(candidate.shiftId, now, thresholdMs);
      if (expired === null) {
        healed += 1;
        continue;
      }
      ended += 1;
      await publishShiftEnded(expired, now, deps);
    } catch (err) {
      errors += 1;
      deps.logger.error(
        {
          event: 'stale_shift_expiry.per_shift_failure',
          shiftId: candidate.shiftId,
          driverId: candidate.driverId,
          err: err instanceof Error ? err.message : String(err),
        },
        'stale-shift-expiry: per-shift close failed',
      );
    }
  }

  if (ended > 0 || errors > 0) {
    // Quiet on all-healed / empty ticks — this fires every minute and would
    // otherwise dominate the log stream when nothing is abandoned.
    deps.logger.info(
      { considered: candidates.length, ended, healed, errors, horizon: now.toISOString() },
      'stale-shift-expiry: auto-ended abandoned shifts',
    );
  }

  return { considered: candidates.length, ended, healed, errors };
}

/**
 * Fan a `driver:shift_ended` envelope to the driver whose shift just closed.
 * Isolated behind its own try/catch — a lost publish degrades to the driver
 * app reading `offline` on next launch, never to a thrown tick.
 */
async function publishShiftEnded(
  shift: ExpiredStaleShift,
  now: Date,
  deps: StaleShiftExpiryJobDeps,
): Promise<void> {
  const publish = deps.publish;
  if (publish === undefined) return;
  const idGen = deps.idGen ?? uuidv7;
  const endedAt = now.toISOString();

  try {
    await publish({
      id: idGen(),
      emittedAt: endedAt,
      source: 'workers',
      event: {
        type: 'driver:shift_ended',
        payload: {
          driverId: shift.driverId,
          shiftId: shift.shiftId,
          reason: 'inactivity_timeout',
          endedAt,
        },
      },
    });
  } catch (err) {
    deps.logger.warn(
      {
        event: 'stale_shift_expiry.publish_failed',
        shiftId: shift.shiftId,
        driverId: shift.driverId,
        err: err instanceof Error ? err.message : String(err),
      },
      'stale-shift-expiry: driver:shift_ended publish failed — driver reads offline on next launch',
    );
  }
}
