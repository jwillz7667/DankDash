/**
 * In-process re-entrancy guard for node-cron ticks (audit L-19).
 *
 * node-cron fires on schedule whether or not the previous invocation has
 * finished. A slow tick (a DB stall, a long Metrc call) then overlaps the
 * next one and both act on the same rows: duplicate dispatch offers,
 * duplicate Metrc POSTs, double payouts. Every worker scheduler wraps its
 * job in this guard so a tick that fires while the previous one is still
 * running is skipped and logged.
 *
 * This guards one process only. Cross-replica safety comes from the DB
 * (row locks, conditional UPDATEs, the one-live-offer unique index).
 */
import { type Logger } from '@dankdash/config';

export interface NonOverlappingTick {
  /** The function to hand to node-cron's `schedule`. */
  readonly run: () => void;
  /** True while a tick is in flight. */
  readonly isRunning: () => boolean;
  /** Resolves when the in-flight tick (if any) settles. For shutdown. */
  readonly idle: () => Promise<void>;
}

/**
 * Wrap `tick` so overlapping invocations are skipped. `tick` must handle
 * its own errors (every scheduler already logs orchestration failures in
 * its `.catch`); anything that still escapes is logged here so the guard
 * always resets.
 */
export function nonOverlappingTick(
  name: string,
  logger: Pick<Logger, 'warn' | 'error'>,
  tick: () => Promise<unknown>,
): NonOverlappingTick {
  let inFlight: Promise<void> | null = null;
  return {
    run: (): void => {
      if (inFlight !== null) {
        logger.warn(
          { job: name, event: 'cron.tick_skipped_overlap' },
          `${name}: previous tick still running — skipping this tick`,
        );
        return;
      }
      inFlight = tick()
        .then(() => undefined)
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          logger.error({ job: name, err: message }, `${name}: tick failed`);
        })
        .finally(() => {
          inFlight = null;
        });
    },
    isRunning: (): boolean => inFlight !== null,
    idle: (): Promise<void> => inFlight ?? Promise.resolve(),
  };
}
