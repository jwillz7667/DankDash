/**
 * The API's single graceful-shutdown path (M-5).
 *
 * Before this existed two handlers raced on SIGTERM: Nest's
 * `enableShutdownHooks()` (which calls `app.close()`) and
 * `registerGracefulShutdown` from @dankdash/observability (which flushed
 * OTel + Sentry and then called `process.exit` without waiting for
 * `app.close()`). The second one usually won, so in-flight requests, a
 * checkout mid-transaction included, were killed on every deploy.
 *
 * Order here is fixed:
 *   1. `app.close()`  — Fastify stops accepting connections and waits for
 *                       in-flight requests to finish; Nest then runs every
 *                       onModuleDestroy / onApplicationShutdown hook (Redis
 *                       quit, pool end). Bounded by `drainTimeoutMs` so a
 *                       wedged request cannot eat Railway's whole 30s grace
 *                       window and lose the telemetry flush as well.
 *   2. telemetry flush — OTel span exporter + Sentry, bounded by
 *                       `flushTimeoutMs`. Runs after the drain so spans for
 *                       the drained requests are included.
 *   3. exit.
 *
 * A second signal while shutting down is logged and ignored; the first one
 * owns the sequence. `main.ts` must NOT call `app.enableShutdownHooks()`.
 */
import type { Logger } from '@dankdash/config';

export interface ClosableApp {
  close(): Promise<void>;
}

export interface ApiShutdownOptions {
  readonly app: ClosableApp;
  readonly otelShutdown: () => Promise<void>;
  readonly sentryClose?: (timeoutMs: number) => Promise<boolean>;
  readonly logger: Logger;
  /** Upper bound on the request drain. Default 20s (Railway grace is 30s). */
  readonly drainTimeoutMs?: number;
  /** Upper bound on the telemetry flush. Default 5s. */
  readonly flushTimeoutMs?: number;
  /** Test injection; defaults to process.on. */
  readonly registerSignal?: (signal: NodeJS.Signals, handler: () => void) => void;
  /** Test injection; defaults to process.exit. */
  readonly exit?: (code: number) => void;
}

export interface ApiShutdownHandle {
  /** Runs the sequence once; later calls resolve to the same promise. */
  shutdown(signal: NodeJS.Signals): Promise<void>;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 20_000;
const DEFAULT_FLUSH_TIMEOUT_MS = 5_000;

type Bounded = { readonly kind: 'done' } | { readonly kind: 'timeout' };

async function withTimeout(work: Promise<unknown>, ms: number): Promise<Bounded> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Bounded>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: 'timeout' });
    }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([work.then((): Bounded => ({ kind: 'done' })), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function installApiShutdown(options: ApiShutdownOptions): ApiShutdownHandle {
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const flushTimeoutMs = options.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS;
  const register =
    options.registerSignal ??
    ((sig: NodeJS.Signals, h: () => void): void => {
      process.on(sig, h);
    });
  const exit = options.exit ?? ((code: number): void => process.exit(code));
  const { logger } = options;

  let running: Promise<void> | null = null;

  const run = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ event: 'api.shutdown.start', signal }, 'shutdown: draining in-flight requests');
    let exitCode = signal === 'SIGTERM' ? 0 : 1;
    try {
      const drained = await withTimeout(options.app.close(), drainTimeoutMs);
      if (drained.kind === 'timeout') {
        exitCode = 1;
        logger.error(
          { event: 'api.shutdown.drain_timeout', drainTimeoutMs },
          'shutdown: app.close() did not finish in time; exiting with requests still open',
        );
      } else {
        logger.info({ event: 'api.shutdown.drained' }, 'shutdown: app closed');
      }
    } catch (err) {
      exitCode = 1;
      logger.error({ event: 'api.shutdown.close_failed', err }, 'shutdown: app.close() threw');
    }

    try {
      const flushed = await withTimeout(
        Promise.all([
          options.otelShutdown(),
          options.sentryClose !== undefined
            ? options.sentryClose(flushTimeoutMs)
            : Promise.resolve(true),
        ]),
        flushTimeoutMs,
      );
      if (flushed.kind === 'timeout') {
        logger.warn(
          { event: 'api.shutdown.flush_timeout', flushTimeoutMs },
          'shutdown: telemetry flush timed out',
        );
      }
    } catch (err) {
      logger.error({ event: 'api.shutdown.flush_failed', err }, 'shutdown: telemetry flush threw');
    }

    exit(exitCode);
  };

  const shutdown = (signal: NodeJS.Signals): Promise<void> => {
    if (running !== null) {
      logger.warn(
        { event: 'api.shutdown.repeat_signal', signal },
        'shutdown: already in progress; ignoring repeated signal',
      );
      return running;
    }
    running = run(signal);
    return running;
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    register(signal, () => {
      void shutdown(signal);
    });
  }
  return { shutdown };
}
