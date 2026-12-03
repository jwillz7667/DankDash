import { describe, expect, it, vi } from 'vitest';

const scheduleMock = vi.fn();

vi.mock('node-cron', () => ({
  schedule: scheduleMock,
}));

const runPaymentReversalJobMock = vi.fn<() => Promise<unknown>>();
vi.mock('./payment-reversal.job.js', () => ({
  runPaymentReversalJob: runPaymentReversalJobMock,
}));

const runWithCronSpanMock = vi.fn(
  (_options: unknown, fn: () => Promise<unknown>): Promise<unknown> => fn(),
);
vi.mock('../../instrumentation/cron-spans.js', () => ({
  runWithCronSpan: runWithCronSpanMock,
}));

const {
  PAYMENT_REVERSAL_CRON_EXPRESSION,
  PAYMENT_REVERSAL_CRON_TIMEZONE,
  schedulePaymentReversalJob,
} = await import('./payment-reversal.scheduler.js');

describe('schedulePaymentReversalJob', () => {
  it('registers a 15-minute America/Chicago task', () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn(), start: vi.fn() });

    schedulePaymentReversalJob({
      payments: {} as never,
      refunds: {} as never,
      ledger: {} as never,
      reverse: (() => Promise.resolve({ kind: 'nothing_to_refund' })) as never,
      retryRefund: (() => Promise.resolve({ kind: 'not_pending' })) as never,
      assignHeld: (() => Promise.resolve(0)) as never,
      logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), child: () => ({}) } as never,
    });

    expect(PAYMENT_REVERSAL_CRON_EXPRESSION).toBe('*/15 * * * *');
    expect(PAYMENT_REVERSAL_CRON_TIMEZONE).toBe('America/Chicago');
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0]?.[0]).toBe('*/15 * * * *');
    expect(scheduleMock.mock.calls[0]?.[2]).toEqual({ timezone: 'America/Chicago' });
  });
});

describe('schedulePaymentReversalJob tick', () => {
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
    runPaymentReversalJobMock.mockReset();
    runWithCronSpanMock.mockClear();
    const deps = {
      payments: {} as never,
      refunds: {} as never,
      ledger: {} as never,
      reverse: (() => Promise.resolve({ kind: 'nothing_to_refund' })) as never,
      retryRefund: (() => Promise.resolve({ kind: 'not_pending' })) as never,
      assignHeld: (() => Promise.resolve(0)) as never,
      logger,
    };
    schedulePaymentReversalJob(
      deps as never,
      cronMetrics === undefined ? {} : { cronMetrics: cronMetrics as never },
    );
  }

  it('runs the job directly when no cron metrics are wired', async () => {
    const logger = makeLogger();
    register(logger);
    runPaymentReversalJobMock.mockResolvedValue(undefined);
    fireRegisteredTick();
    await vi.waitFor(() => expect(runPaymentReversalJobMock).toHaveBeenCalledTimes(1));
    expect(runWithCronSpanMock).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('wraps the job in a cron span when metrics are wired', async () => {
    const logger = makeLogger();
    register(logger, {});
    runPaymentReversalJobMock.mockResolvedValue(undefined);
    fireRegisteredTick();
    await vi.waitFor(() => expect(runPaymentReversalJobMock).toHaveBeenCalledTimes(1));
    expect(runWithCronSpanMock.mock.calls[0]?.[0]).toMatchObject({ name: 'payment-reversal' });
  });

  it.each([
    [new Error('ledger query failed'), 'ledger query failed'],
    ['not an error', 'unknown error'],
  ])('logs an orchestration failure (%s) instead of crashing', async (thrown, logged) => {
    const logger = makeLogger();
    register(logger);
    runPaymentReversalJobMock.mockRejectedValue(thrown);
    fireRegisteredTick();
    await vi.waitFor(() =>
      expect(logger.error).toHaveBeenCalledWith(
        { err: logged },
        'payment reversal sweep orchestration failed',
      ),
    );
  });
});
