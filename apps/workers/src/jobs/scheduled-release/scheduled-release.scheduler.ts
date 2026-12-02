/**
 * Cron wrapper around runScheduledReleaseJob.
 *
 * Schedule: `*\/30 * * * * *` — every 30 seconds (node-cron's 6-field format
 * puts seconds first). The dispatch lead is 20 minutes, so a 30s scan gives
 * sub-minute release latency against the scheduled window while keeping the
 * DB scan (a single partial-index lookup) cheap. As with the dispatch tick,
 * no timezone is set — a timezone option flips node-cron onto its 5-field
 * parser and breaks the seconds field.
 *
 * `runOnInit` off: a worker restart should not double-fire; the next tick is
 * at most 30s away.
 */
import { type ScheduledTask, schedule } from 'node-cron';
import { nonOverlappingTick } from '../../shared/non-overlapping-tick.js';
import { runScheduledReleaseJob, type ScheduledReleaseJobDeps } from './scheduled-release.job.js';

export const SCHEDULED_RELEASE_CRON_EXPRESSION = '*/30 * * * * *';

export function scheduleScheduledReleaseJob(deps: ScheduledReleaseJobDeps): ScheduledTask {
  return schedule(
    SCHEDULED_RELEASE_CRON_EXPRESSION,
    nonOverlappingTick('scheduled-release', deps.logger, async () => {
      await runScheduledReleaseJob({ now: new Date(), deps }).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'unknown error';
        deps.logger.error({ err: message }, 'scheduled-release job orchestration failed');
      });
    }).run,
  );
}
