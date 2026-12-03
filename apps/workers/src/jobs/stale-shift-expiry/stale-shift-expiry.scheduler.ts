/**
 * Cron wrapper around runStaleShiftExpiryJob.
 *
 * Schedule: `0 * * * * *` — once a minute, on the minute. Far coarser than
 * the dispatch/offer ticks: the inactivity threshold is 45 minutes, so a
 * minute of granularity on "when exactly did we notice" is irrelevant, and a
 * once-a-minute scan of the (small) open-shift set is negligible DB work.
 *
 * A hung tick can never compound damage — each run re-scans from scratch and
 * every close is idempotent (a shift already closed by the API self-heal or a
 * prior tick returns null).
 */
import { type ScheduledTask, schedule } from 'node-cron';
import { nonOverlappingTick } from '../../shared/non-overlapping-tick.js';
import { runStaleShiftExpiryJob, type StaleShiftExpiryJobDeps } from './stale-shift-expiry.job.js';

export const STALE_SHIFT_EXPIRY_CRON_EXPRESSION = '0 * * * * *';

export function scheduleStaleShiftExpiryJob(deps: StaleShiftExpiryJobDeps): ScheduledTask {
  return schedule(
    STALE_SHIFT_EXPIRY_CRON_EXPRESSION,
    nonOverlappingTick('stale-shift-expiry', deps.logger, async () => {
      await runStaleShiftExpiryJob({ now: new Date(), deps }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'unknown error';
        deps.logger.error({ err: message }, 'stale-shift-expiry orchestration failed');
      });
    }).run,
  );
}
