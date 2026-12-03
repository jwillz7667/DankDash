import {
  type DispensariesRepository,
  type DispensaryStaffRepository,
  type OrdersRepository,
  type UsersRepository,
} from '@dankdash/db';
import { type DispatchOutcome } from '@dankdash/notifications';
import { describe, expect, it, vi } from 'vitest';
import {
  MetrcEscalationUndeliveredError,
  createMetrcAlertNotifier,
  type MetrcAlertDispatcher,
} from './metrc-alert-notifier.js';

const DELIVERED: DispatchOutcome = {
  skipped: false,
  results: [{ channel: 'email', notificationId: 'n1', outcome: { ok: true, providerRef: 'r' } }],
};
const FAILED: DispatchOutcome = {
  skipped: false,
  results: [
    { channel: 'email', notificationId: 'n1', outcome: { ok: false, error: 'x', retryable: true } },
  ],
};

function build(opts: {
  readonly staff?: ReadonlyArray<{ userId: string; role: string; acceptedAt: Date | null }>;
  readonly admins?: readonly string[];
  readonly outcome?: DispatchOutcome;
}): {
  notifier: ReturnType<typeof createMetrcAlertNotifier>;
  dispatch: ReturnType<typeof vi.fn>;
} {
  const dispatch = vi.fn(() => Promise.resolve(opts.outcome ?? DELIVERED));
  const notifier = createMetrcAlertNotifier({
    dispatcher: { dispatch } as unknown as MetrcAlertDispatcher,
    dispensaries: {
      findById: (id: string) =>
        Promise.resolve(id === 'd1' ? { dba: null, legalName: 'Green LLC' } : null),
    } as unknown as DispensariesRepository,
    staff: {
      listActiveForDispensary: () => Promise.resolve(opts.staff ?? []),
    } as unknown as DispensaryStaffRepository,
    users: {
      listActiveByRoles: () => Promise.resolve((opts.admins ?? []).map((id) => ({ id }))),
    } as unknown as UsersRepository,
    orders: {
      findById: (id: string) => Promise.resolve(id === 'o1' ? { shortCode: 'DD7' } : null),
    } as unknown as OrdersRepository,
    clock: () => new Date('2026-12-02T05:30:00.000Z'),
  });
  return { notifier, dispatch };
}

describe('createMetrcAlertNotifier', () => {
  it('emails accepted owners/managers and admins once each about a failed report', async () => {
    const { notifier, dispatch } = build({
      staff: [
        { userId: 'owner', role: 'owner', acceptedAt: new Date() },
        { userId: 'mgr', role: 'manager', acceptedAt: new Date() },
        { userId: 'bud', role: 'budtender', acceptedAt: new Date() },
        { userId: 'invitee', role: 'owner', acceptedAt: null },
      ],
      admins: ['admin', 'owner'],
    });
    await notifier.reportFailed({
      metrcTransactionId: 'm1',
      orderId: 'o1',
      dispensaryId: 'd1',
      reason: '[422] bad tag',
    });
    const calls = dispatch.mock.calls.map((c: unknown[]) => c[0] as Record<string, unknown>);
    expect(calls.map((c) => c['userId'])).toEqual(['owner', 'mgr', 'admin']);
    expect(calls[0]).toMatchObject({
      templateKey: 'vendor.metrc.report_failed',
      payload: { dispensaryName: 'Green LLC', shortCode: 'DD7', reason: '[422] bad tag' },
      idempotencyKey: 'metrc-report-failed:m1',
    });
  });

  it('falls back to ids when the order or dispensary is gone, and still reaches admins', async () => {
    const { notifier, dispatch } = build({ admins: ['admin'] });
    await notifier.reportFailed({
      metrcTransactionId: 'm2',
      orderId: 'gone',
      dispensaryId: null,
      reason: 'order not found',
    });
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
      payload: { dispensaryName: 'an unknown dispensary', shortCode: 'gone' },
    });
    const missing = build({ admins: ['admin'] });
    await missing.notifier.reconciliationDiscrepancies({
      dispensaryId: 'd-missing',
      kinds: ['missing_upstream'],
      discrepancyCount: 1,
    });
    expect(missing.dispatch.mock.calls[0]?.[0]).toMatchObject({
      payload: { dispensaryName: 'd-missing' },
    });
  });

  it('sends one digest per recipient, keyed on the batch of rows (audit H-9)', async () => {
    const { notifier, dispatch } = build({ admins: ['admin'] });
    const failures = [
      { metrcTransactionId: 'm2', orderId: 'gone', dispensaryId: 'd1', reason: 'b' },
      { metrcTransactionId: 'm1', orderId: 'o1', dispensaryId: 'd1', reason: 'a' },
    ];
    await notifier.reportFailedDigest({ dispensaryId: 'd1', failures });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const call = dispatch.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call).toMatchObject({
      userId: 'admin',
      templateKey: 'vendor.metrc.report_failed_digest',
      payload: {
        dispensaryName: 'Green LLC',
        failedCount: 2,
        orders: [
          { shortCode: 'gone', reason: 'b' },
          { shortCode: 'DD7', reason: 'a' },
        ],
      },
    });
    // Same rows in another order produce the same key; a different batch does not.
    const again = build({ admins: ['admin'] });
    await again.notifier.reportFailedDigest({
      dispensaryId: 'd1',
      failures: [...failures].reverse(),
    });
    const other = build({ admins: ['admin'] });
    await other.notifier.reportFailedDigest({
      dispensaryId: 'd1',
      failures: [failures[0]!, { ...failures[1]!, metrcTransactionId: 'm3' }],
    });
    const keyOf = (d: ReturnType<typeof vi.fn>): unknown =>
      (d.mock.calls[0]?.[0] as Record<string, unknown>)['idempotencyKey'];
    expect(keyOf(again.dispatch)).toBe(call['idempotencyKey']);
    expect(keyOf(other.dispatch)).not.toBe(call['idempotencyKey']);
    expect(String(call['idempotencyKey'])).toMatch(/^metrc-report-failed-digest:d1:[0-9a-f]{32}$/u);
  });

  it('keys the discrepancy summary on the Central-time day', async () => {
    const { notifier, dispatch } = build({ admins: ['admin'] });
    await notifier.reconciliationDiscrepancies({
      dispensaryId: 'd1',
      kinds: ['unexpected_upstream'],
      discrepancyCount: 2,
    });
    // 05:30Z on Dec 2 is still Dec 1 in America/Chicago.
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
      templateKey: 'vendor.metrc.reconciliation_discrepancy',
      idempotencyKey: 'metrc-discrepancy:d1:2026-12-01:2',
    });
  });

  it('counts an earlier duplicate as reached', async () => {
    const { notifier } = build({
      admins: ['admin'],
      outcome: { skipped: true, reason: 'duplicate' },
    });
    await expect(
      notifier.reportFailed({
        metrcTransactionId: 'm',
        orderId: 'o1',
        dispensaryId: 'd1',
        reason: 'r',
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects when nobody could be told', async () => {
    const none = build({});
    await expect(
      none.notifier.reportFailed({
        metrcTransactionId: 'm',
        orderId: 'o1',
        dispensaryId: 'd1',
        reason: 'r',
      }),
    ).rejects.toBeInstanceOf(MetrcEscalationUndeliveredError);
    const failing = build({ admins: ['admin'], outcome: FAILED });
    await expect(
      failing.notifier.reconciliationDiscrepancies({
        dispensaryId: 'd1',
        kinds: ['x'],
        discrepancyCount: 1,
      }),
    ).rejects.toThrow(/reached no recipient/);
    const missingUser = build({
      admins: ['admin'],
      outcome: { skipped: true, reason: 'user_not_found' },
    });
    await expect(
      missingUser.notifier.reportFailed({
        metrcTransactionId: 'm',
        orderId: 'o1',
        dispensaryId: 'd1',
        reason: 'r',
      }),
    ).rejects.toBeInstanceOf(MetrcEscalationUndeliveredError);
  });
});
