/**
 * Cron wrapper around `runMetrcReconciliationJob`.
 *
 * Schedule: 04:00 America/Chicago daily. 04:00 is outside the 02:00–03:00
 * hour that daylight-saving transitions skip or repeat, so the run fires
 * exactly once every day.
 *
 * The tick runs through the shared `TickTracker` so a slow run (many
 * dispensaries, a slow Metrc) is never overlapped by the next one and is
 * awaited by graceful shutdown. Orchestration errors are logged and
 * swallowed; per-dispensary errors are isolated inside the job.
 */
import { type ScheduledTask, schedule } from 'node-cron';
import { type TickTracker, guardedTick, workerTicks } from '../../lib/tick-guard.js';
import {
  runMetrcReconciliationJob,
  type MetrcReconciliationJobDeps,
} from './metrc-reconciliation.job.js';

export const METRC_RECONCILIATION_CRON_EXPRESSION = '0 4 * * *';
export const METRC_RECONCILIATION_CRON_TIMEZONE = 'America/Chicago';
export const METRC_RECONCILIATION_TICK_NAME = 'metrc-reconciliation';

export function scheduleMetrcReconciliationJob(
  deps: MetrcReconciliationJobDeps,
  tracker: TickTracker = workerTicks,
): ScheduledTask {
  return schedule(
    METRC_RECONCILIATION_CRON_EXPRESSION,
    () => {
      void guardedTick(
        tracker,
        METRC_RECONCILIATION_TICK_NAME,
        deps.logger,
        () => runMetrcReconciliationJob({ now: new Date(), deps }),
        (err: unknown) => {
          const message = err instanceof Error ? err.message : 'unknown error';
          deps.logger.error(
            { err: message, event: 'metrc.reconcile.scheduler_failed' },
            'metrc reconciliation orchestration failed',
          );
        },
      );
    },
    { timezone: METRC_RECONCILIATION_CRON_TIMEZONE },
  );
}
