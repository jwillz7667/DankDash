/**
 * Re-entrancy guard and in-flight tracker for cron ticks.
 *
 * node-cron fires its callback on schedule whether or not the previous
 * invocation finished. For jobs that call slow external systems (Metrc,
 * Aeropay) an overlapping tick re-reads state the first tick is still
 * acting on, which is how a slow Metrc turned into duplicate receipts
 * (audit H-6). `run(name, fn)` skips a tick while the previous run of the
 * same job is still in flight.
 *
 * The tracker also gives graceful shutdown something to wait on (audit
 * M-5): `drain(timeoutMs)` stops new ticks from starting and resolves once
 * every in-flight tick settled or the deadline passed, whichever is first.
 *
 * One process-wide tracker (`workerTicks`) is shared by every scheduler so
 * `main.ts` can drain all of them with a single call.
 */
import { type Logger } from '@dankdash/config';

export type TickRunResult<T> =
  | { readonly ran: true; readonly value: T }
  | { readonly ran: false; readonly reason: 'overlap' | 'shutting_down' };

export interface DrainResult {
  /** True when every in-flight tick settled before the deadline. */
  readonly drained: boolean;
  /** Names of ticks still running at the deadline. */
  readonly pending: readonly string[];
}

export class TickTracker {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private accepting = true;

  /**
   * False once `drain` was called. Long ticks poll it to stop picking up
   * new work while the process shuts down (audit M-5).
   */
  isAccepting(): boolean {
    return this.accepting;
  }

  isRunning(name: string): boolean {
    return this.inFlight.has(name);
  }

  runningNames(): readonly string[] {
    return [...this.inFlight.keys()];
  }

  /**
   * Runs `fn` unless a previous run of `name` is still in flight or the
   * process is shutting down. Rejections propagate to the caller (the
   * scheduler's own `.catch` stays the orchestration boundary).
   */
  async run<T>(name: string, fn: () => Promise<T>): Promise<TickRunResult<T>> {
    if (!this.accepting) return { ran: false, reason: 'shutting_down' };
    if (this.inFlight.has(name)) return { ran: false, reason: 'overlap' };
    const promise = fn();
    this.inFlight.set(name, promise);
    try {
      return { ran: true, value: await promise };
    } finally {
      this.inFlight.delete(name);
    }
  }

  /**
   * Stops accepting new ticks and waits for in-flight ones, bounded by
   * `timeoutMs`. Never rejects: a tick that fails during drain has
   * already been logged by its scheduler.
   */
  async drain(timeoutMs: number): Promise<DrainResult> {
    this.accepting = false;
    const pending = [...this.inFlight.values()].map((p) =>
      p.then(
        () => undefined,
        () => undefined,
      ),
    );
    if (pending.length === 0) return { drained: true, pending: [] };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, timeoutMs);
    });
    const outcome = await Promise.race([
      Promise.all(pending).then(() => 'settled' as const),
      deadline,
    ]);
    if (timer !== undefined) clearTimeout(timer);
    return outcome === 'settled'
      ? { drained: true, pending: [] }
      : { drained: false, pending: this.runningNames() };
  }
}

/** Process-wide tracker shared by every worker scheduler. */
export const workerTicks = new TickTracker();

/**
 * Convenience wrapper for a cron callback: runs the tick through the
 * tracker, logs a skipped overlap at warn, and routes a rejection to
 * `onError`. Returns the promise so tests can await it.
 */
export function guardedTick(
  tracker: TickTracker,
  name: string,
  logger: Logger,
  fn: () => Promise<unknown>,
  onError: (err: unknown) => void,
): Promise<void> {
  return tracker.run(name, fn).then(
    (result) => {
      if (!result.ran && result.reason === 'overlap') {
        logger.warn(
          { event: 'workers.tick_skipped_overlap', job: name },
          'previous tick still running; skipping this one',
        );
      }
    },
    (err: unknown) => {
      onError(err);
    },
  );
}
