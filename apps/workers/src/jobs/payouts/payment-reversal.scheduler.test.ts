import { describe, expect, it, vi } from 'vitest';

const scheduleMock = vi.fn();

vi.mock('node-cron', () => ({
  schedule: scheduleMock,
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
