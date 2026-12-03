/**
 * Cron wrapper around `runMetrcReportingJob`.
 *
 * Schedule: `* /1 * * * *` — every minute (5-field cron). One minute is
 * the lower bound of the retry ladder, so any finer granularity would
 * just find rows whose `next_retry_at` has not elapsed.
 *
 * Re-entrancy (audit H-6): the tick runs through the shared
 * `TickTracker`; if the previous tick is still running (slow Metrc, a
 * long backlog) the new one is skipped instead of overlapping it. The job
 * itself also stops claiming rows after its tick budget, so a tick never
 * runs much past the next scheduled one.
 *
 * Errors at the orchestration layer are logged and swallowed; the other
 * crons in the same process keep running.
 */
import { type ScheduledTask, schedule } from 'node-cron';
import { type TickTracker, guardedTick, workerTicks } from '../../lib/tick-guard.js';
import { runMetrcReportingJob, type MetrcReportingJobDeps } from './metrc-reporting.job.js';

export const METRC_REPORTING_CRON_EXPRESSION = '*/1 * * * *';
export const METRC_REPORTING_TICK_NAME = 'metrc-reporting';

export function scheduleMetrcReportingJob(
  deps: MetrcReportingJobDeps,
  tracker: TickTracker = workerTicks,
): ScheduledTask {
  return schedule(METRC_REPORTING_CRON_EXPRESSION, () => {
    void guardedTick(
      tracker,
      METRC_REPORTING_TICK_NAME,
      deps.logger,
      () =>
        runMetrcReportingJob({
          now: new Date(),
          deps,
          // Stop claiming rows once shutdown starts (audit M-5).
          shouldContinue: () => tracker.isAccepting(),
        }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : 'unknown error';
        deps.logger.error({ err: message }, 'metrc reporting job orchestration failed');
      },
    );
  });
}
