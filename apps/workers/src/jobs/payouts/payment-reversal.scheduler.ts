/**
 * Cron wrapper around runPaymentReversalJob. Every 15 minutes: frequent
 * enough that a customer whose canceled order the API listener missed is
 * refunded within the hour, sparse enough that the provider calls stay
 * negligible (the work list is normally empty).
 */
import { type ScheduledTask, schedule } from 'node-cron';
import { runWithCronSpan, type CronMetrics } from '../../instrumentation/cron-spans.js';
import { runPaymentReversalJob, type PaymentReversalJobDeps } from './payment-reversal.job.js';

export const PAYMENT_REVERSAL_CRON_EXPRESSION = '*/15 * * * *';
export const PAYMENT_REVERSAL_CRON_TIMEZONE = 'America/Chicago';

export function schedulePaymentReversalJob(
  deps: PaymentReversalJobDeps,
  options: { readonly cronMetrics?: CronMetrics } = {},
): ScheduledTask {
  return schedule(
    PAYMENT_REVERSAL_CRON_EXPRESSION,
    () => {
      const run = (): Promise<unknown> => runPaymentReversalJob({ now: new Date(), deps });
      const wrapped: Promise<unknown> =
        options.cronMetrics === undefined
          ? run()
          : runWithCronSpan({ name: 'payment-reversal', metrics: options.cronMetrics }, run);
      void wrapped.catch((err: unknown) => {
        // Per-row failures are handled inside the job; reaching here means the
        // work-list query itself failed. Log and let the next tick retry.
        deps.logger.error(
          { err: err instanceof Error ? err.message : 'unknown error' },
          'payment reversal sweep orchestration failed',
        );
      });
    },
    { timezone: PAYMENT_REVERSAL_CRON_TIMEZONE },
  );
}
