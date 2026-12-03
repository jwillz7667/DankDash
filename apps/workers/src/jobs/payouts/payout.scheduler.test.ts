/**
 * schedulePayoutJob wiring tests. The scheduler module is mostly a thin
 * wrapper around node-cron — these tests pin the constants and the
 * orchestration-level error-handling contract (that a thrown error from
 * runPayoutJob is logged via deps.logger.error rather than crashing the
 * tick).
 */
import { describe, expect, it, vi } from 'vitest';

const scheduleMock = vi.fn();

vi.mock('node-cron', () => ({
  schedule: scheduleMock,
}));

const runPayoutJobMock = vi.fn<() => Promise<unknown>>();
vi.mock('./payout.job.js', () => ({
  runPayoutJob: runPayoutJobMock,
}));

const runWithCronSpanMock = vi.fn(
  (_options: unknown, fn: () => Promise<unknown>): Promise<unknown> => fn(),
);
vi.mock('../../instrumentation/cron-spans.js', () => ({
  runWithCronSpan: runWithCronSpanMock,
}));

const { PAYOUT_CRON_EXPRESSION, PAYOUT_CRON_TIMEZONE, schedulePayoutJob } =
  await import('./payout.scheduler.js');

describe('PAYOUT_CRON_EXPRESSION / PAYOUT_CRON_TIMEZONE', () => {
  it('fires at 03:00 every day, America/Chicago', () => {
    expect(PAYOUT_CRON_EXPRESSION).toBe('0 3 * * *');
    expect(PAYOUT_CRON_TIMEZONE).toBe('America/Chicago');
  });
});

describe('schedulePayoutJob', () => {
  it('registers a node-cron task with the payout expression and timezone', () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });

    const deps = {
      dispensaries: {} as never,
      drivers: {} as never,
      ledger: {} as never,
      payouts: {} as never,
      claimPayout: (() => Promise.resolve({ kind: 'nothing', netCents: 0 })) as never,
      aeropay: {} as never,
      logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), child: () => ({}) } as never,
    };

    schedulePayoutJob(deps);

    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0]?.[0]).toBe('0 3 * * *');
    expect(scheduleMock.mock.calls[0]?.[2]).toEqual({ timezone: 'America/Chicago' });
    expect(typeof scheduleMock.mock.calls[0]?.[1]).toBe('function');
  });
});

describe('schedulePayoutJob tick', () => {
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
    runPayoutJobMock.mockReset();
    runWithCronSpanMock.mockClear();
    const deps = {
      dispensaries: {} as never,
      drivers: {} as never,
      ledger: {} as never,
      payouts: {} as never,
      claimPayout: (() => Promise.resolve({ kind: 'nothing', netCents: 0 })) as never,
      aeropay: {} as never,
      logger,
    };
    schedulePayoutJob(
      deps as never,
      cronMetrics === undefined ? {} : { cronMetrics: cronMetrics as never },
    );
  }

  it('runs the job directly when no cron metrics are wired', async () => {
    const logger = makeLogger();
    register(logger);
    runPayoutJobMock.mockResolvedValue(undefined);
    fireRegisteredTick();
    await vi.waitFor(() => expect(runPayoutJobMock).toHaveBeenCalledTimes(1));
    expect(runWithCronSpanMock).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('wraps the job in a cron span when metrics are wired', async () => {
    const logger = makeLogger();
    register(logger, {});
    runPayoutJobMock.mockResolvedValue(undefined);
    fireRegisteredTick();
    await vi.waitFor(() => expect(runPayoutJobMock).toHaveBeenCalledTimes(1));
    expect(runWithCronSpanMock.mock.calls[0]?.[0]).toMatchObject({ name: 'payouts' });
  });

  it.each([
    [new Error('ledger query failed'), 'ledger query failed'],
    ['not an error', 'unknown error'],
  ])('logs an orchestration failure (%s) instead of crashing', async (thrown, logged) => {
    const logger = makeLogger();
    register(logger);
    runPayoutJobMock.mockRejectedValue(thrown);
    fireRegisteredTick();
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith({ err: logged }, 'payout job orchestration failed'),
    );
  });
});
