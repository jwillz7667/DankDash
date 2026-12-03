/**
 * schedulePayoutReconciliationJob wiring tests. Pins the cron constants and
 * that the scheduler registers a node-cron task with the right expression +
 * timezone (the orchestration-level error handling is covered by the job's
 * own per-row isolation).
 */
import { describe, expect, it, vi } from 'vitest';

const scheduleMock = vi.fn();

vi.mock('node-cron', () => ({
  schedule: scheduleMock,
}));

const runPayoutReconciliationJobMock = vi.fn<() => Promise<unknown>>();
vi.mock('./payout-reconciliation.job.js', () => ({
  runPayoutReconciliationJob: runPayoutReconciliationJobMock,
}));

const runWithCronSpanMock = vi.fn(
  (_options: unknown, fn: () => Promise<unknown>): Promise<unknown> => fn(),
);
vi.mock('../../instrumentation/cron-spans.js', () => ({
  runWithCronSpan: runWithCronSpanMock,
}));

const {
  PAYOUT_RECONCILIATION_CRON_EXPRESSION,
  PAYOUT_RECONCILIATION_CRON_TIMEZONE,
  schedulePayoutReconciliationJob,
} = await import('./payout-reconciliation.scheduler.js');

describe('PAYOUT_RECONCILIATION_CRON_EXPRESSION / TIMEZONE', () => {
  it('fires every 30 minutes, America/Chicago', () => {
    expect(PAYOUT_RECONCILIATION_CRON_EXPRESSION).toBe('*/30 * * * *');
    expect(PAYOUT_RECONCILIATION_CRON_TIMEZONE).toBe('America/Chicago');
  });
});

describe('schedulePayoutReconciliationJob', () => {
  it('registers a node-cron task with the reconciliation expression and timezone', () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });

    const deps = {
      payouts: {} as never,
      aeropay: {} as never,
      logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), child: () => ({}) } as never,
    };

    schedulePayoutReconciliationJob(deps);

    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0]?.[0]).toBe('*/30 * * * *');
    expect(scheduleMock.mock.calls[0]?.[2]).toEqual({ timezone: 'America/Chicago' });
    expect(typeof scheduleMock.mock.calls[0]?.[1]).toBe('function');
  });
});

describe('schedulePayoutReconciliationJob tick', () => {
  function makeLogger(): {
    readonly error: ReturnType<typeof vi.fn>;
    readonly info: ReturnType<typeof vi.fn>;
    readonly warn: ReturnType<typeof vi.fn>;
    readonly child: () => object;
  } {
    return { error: vi.fn(), info: vi.fn(), warn: vi.fn(), child: () => ({}) };
  }

  function fireRegisteredTick(): void {
    const tick = scheduleMock.mock.calls[0]?.[1] as (() => void) | undefined;
    if (tick === undefined) throw new TypeError('no tick registered');
    tick();
  }

  function register(
    logger: ReturnType<typeof makeLogger>,
    cronMetrics?: Record<string, unknown>,
  ): void {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });
    runPayoutReconciliationJobMock.mockReset();
    runWithCronSpanMock.mockClear();
    const deps = {
      payouts: {} as never,
      aeropay: {} as never,
      logger,
    };
    schedulePayoutReconciliationJob(
      deps as never,
      cronMetrics === undefined ? {} : { cronMetrics: cronMetrics as never },
    );
  }

  it('runs the job directly when no cron metrics are wired', async () => {
    const logger = makeLogger();
    register(logger);
    runPayoutReconciliationJobMock.mockResolvedValue(undefined);
    fireRegisteredTick();
    await vi.waitFor(() => expect(runPayoutReconciliationJobMock).toHaveBeenCalledTimes(1));
    expect(runWithCronSpanMock).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('wraps the job in a cron span when metrics are wired', async () => {
    const logger = makeLogger();
    register(logger, {});
    runPayoutReconciliationJobMock.mockResolvedValue(undefined);
    fireRegisteredTick();
    await vi.waitFor(() => expect(runPayoutReconciliationJobMock).toHaveBeenCalledTimes(1));
    expect(runWithCronSpanMock.mock.calls[0]?.[0]).toMatchObject({ name: 'payout-reconciliation' });
  });

  it.each([
    [new Error('ledger query failed'), 'ledger query failed'],
    ['not an error', 'unknown error'],
  ])('logs an orchestration failure (%s) instead of crashing', async (thrown, logged) => {
    const logger = makeLogger();
    register(logger);
    runPayoutReconciliationJobMock.mockRejectedValue(thrown);
    fireRegisteredTick();
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        { err: logged },
        'payout reconciliation orchestration failed',
      ),
    );
  });
});
