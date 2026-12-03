/**
 * scheduleMetrcReportingJob wiring tests. Mirrors the partition + webhook
 * scheduler tests — pins the cron expression constant and verifies the
 * (expression, fn) pair handed to node-cron. The fn itself is wrapped to
 * swallow per-tick errors so the cron continues firing; we assert that
 * behavior by handing it a deps-shape whose `claimNextDue` throws
 * and confirming the wrapper logs but does not re-throw.
 */
import { describe, expect, it, vi } from 'vitest';

const scheduleMock = vi.fn();

vi.mock('node-cron', () => ({
  schedule: scheduleMock,
}));

const { METRC_REPORTING_CRON_EXPRESSION, scheduleMetrcReportingJob } =
  await import('./metrc-reporting.scheduler.js');

interface LoggerStub {
  error: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
  child: () => LoggerStub;
}

function makeLogger(): LoggerStub {
  const stub: LoggerStub = {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    child: () => stub,
  };
  return stub;
}

describe('METRC_REPORTING_CRON_EXPRESSION', () => {
  it('fires every minute — the lower bound of the spec retry ladder', () => {
    expect(METRC_REPORTING_CRON_EXPRESSION).toBe('*/1 * * * *');
  });
});

describe('scheduleMetrcReportingJob', () => {
  it('registers a node-cron task at the metrc reporting expression', () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });

    const deps = {
      metricTransactions: {} as never,
      orders: {} as never,
      orderItems: {} as never,
      dispensaries: {} as never,
      metrc: {} as never,
      encryption: {} as never,
      logger: makeLogger() as never,
    };

    scheduleMetrcReportingJob(deps);

    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0]?.[0]).toBe('*/1 * * * *');
    expect(typeof scheduleMock.mock.calls[0]?.[1]).toBe('function');
  });

  it('swallows orchestration failures and logs at error level (cron keeps firing)', async () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });

    const claimErr = new Error('postgres pool drained');
    const logger = makeLogger();
    const deps = {
      // Only `metricTransactions.claimNextDue` is touched by the job's
      // first await — every other dep can stay an empty shell.
      metricTransactions: {
        claimNextDue: () => Promise.reject(claimErr),
      } as never,
      orders: {} as never,
      orderItems: {} as never,
      dispensaries: {} as never,
      metrc: {} as never,
      encryption: {} as never,
      logger: logger as never,
    };

    scheduleMetrcReportingJob(deps);
    const tickFn = scheduleMock.mock.calls[0]?.[1] as () => void;
    expect(tickFn).toBeDefined();

    // Invoke the wrapper synchronously; await a microtask flush so the
    // .catch() arm has a chance to run before we assert.
    tickFn();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]?.[0]).toMatchObject({ err: 'postgres pool drained' });
  });

  it('skips a tick while the previous one is still running (audit H-6)', async () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });
    const { TickTracker } = await import('../../lib/tick-guard.js');
    const tracker = new TickTracker();
    let release: () => void = () => undefined;
    const claimNextDue = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          release = () => resolve(null);
        }),
    );
    const logger = makeLogger();
    const deps = {
      metricTransactions: { claimNextDue } as never,
      orders: {} as never,
      orderItems: {} as never,
      dispensaries: {} as never,
      metrc: {} as never,
      encryption: {} as never,
      logger: logger as never,
    };
    scheduleMetrcReportingJob(deps, tracker);
    const tickFn = scheduleMock.mock.calls[0]?.[1] as () => void;
    tickFn();
    tickFn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(claimNextDue).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'workers.tick_skipped_overlap' }),
      expect.any(String),
    );
    release();
    const drained = await tracker.drain(1_000);
    expect(drained.drained).toBe(true);
  });
  it('stops claiming rows once shutdown starts mid-tick (audit M-5)', async () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });
    const { TickTracker } = await import('../../lib/tick-guard.js');
    const tracker = new TickTracker();
    let release: () => void = () => undefined;
    // The first claim blocks until released; any further claim would hand
    // out another row. A row without a lease token is skipped without
    // touching Metrc, so the fake needs no other repository.
    const claimNextDue = vi.fn(
      () =>
        new Promise<{ id: string; orderId: string; leaseToken: null }>((resolve) => {
          release = () => resolve({ id: 'r', orderId: 'o', leaseToken: null });
        }),
    );
    const deps = {
      metricTransactions: { claimNextDue } as never,
      orders: {} as never,
      orderItems: {} as never,
      dispensaries: {} as never,
      metrc: {} as never,
      encryption: {} as never,
      logger: makeLogger() as never,
    };
    scheduleMetrcReportingJob(deps, tracker);
    const tickFn = scheduleMock.mock.calls[0]?.[1] as () => void;
    tickFn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(claimNextDue).toHaveBeenCalledTimes(1);

    const draining = tracker.drain(1_000);
    release();
    const drained = await draining;

    expect(drained.drained).toBe(true);
    expect(claimNextDue).toHaveBeenCalledTimes(1);
  });
});
