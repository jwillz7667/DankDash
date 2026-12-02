/**
 * Cron wrapper around runTtlSweeperJob.
 *
 * Schedule: every 15 minutes. The shortest TTL swept is the 4-hour cart TTL,
 * so a quarter-hour of slack on deletion is irrelevant (the API already
 * refuses expired carts); the DELETEs are indexed range scans on
 * `expires_at`.
 *
 * Re-entrancy: a tick that is still running when the next one fires is
 * skipped (logged), so slow ticks never pile up on the pool.
 */
import { type ScheduledTask, schedule } from 'node-cron';
import { runWithCronSpan, type CronMetrics } from '../../instrumentation/cron-spans.js';
import { runTtlSweeperJob, type TtlSweeperJobDeps } from './ttl-sweeper.job.js';

export const TTL_SWEEPER_CRON_EXPRESSION = '*/15 * * * *';

export interface ScheduleTtlSweeperJobOptions {
  readonly cronMetrics?: CronMetrics;
}

/**
 * The tick body, exported for tests: runs the sweep unless a previous run is
 * still in flight.
 */
export function createTtlSweeperTick(
  deps: TtlSweeperJobDeps,
  options: ScheduleTtlSweeperJobOptions = {},
): () => Promise<void> {
  let inFlight = false;
  return async (): Promise<void> => {
    if (inFlight) {
      deps.logger.warn({ job: 'ttl_sweeper' }, 'ttl sweep still running; skipping this tick');
      return;
    }
    inFlight = true;
    try {
      const run = (): Promise<unknown> => runTtlSweeperJob({ now: new Date(), deps });
      await (options.cronMetrics === undefined
        ? run()
        : runWithCronSpan({ name: 'ttl-sweeper', metrics: options.cronMetrics }, run));
    } catch (err) {
      // The job isolates per-table failures; reaching here means the
      // orchestration itself failed. The next tick retries.
      deps.logger.error(
        { err: err instanceof Error ? err.message : 'unknown error' },
        'ttl sweeper orchestration failed',
      );
    } finally {
      inFlight = false;
    }
  };
}

export function scheduleTtlSweeperJob(
  deps: TtlSweeperJobDeps,
  options: ScheduleTtlSweeperJobOptions = {},
): ScheduledTask {
  const tick = createTtlSweeperTick(deps, options);
  return schedule(TTL_SWEEPER_CRON_EXPRESSION, () => {
    void tick();
  });
}
