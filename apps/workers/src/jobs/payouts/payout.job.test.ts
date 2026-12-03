/**
 * runPayoutJob unit tests (C-2, H-14, M-3, M-26).
 *
 * In-memory fakes model the unpaid-ledger claim: `claimPayout` returns a
 * created payout or "nothing" per recipient. The real allocation / locking SQL
 * is covered by apps/workers/test/integration/payouts.job.test.ts and the db
 * integration suite.
 */
import { type AeropayPayout, type CreatePayoutInput } from '@dankdash/aeropay';
import { type Logger } from '@dankdash/config';
import {
  type Dispensary,
  type Driver,
  type Payout,
  type PayoutClaim,
  type PayoutRecipient,
  type PayoutStatus,
} from '@dankdash/db';
import { ExternalServiceError, PaymentError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  STALE_PENDING_MINUTES,
  STALE_PENDING_PAGE_SIZE,
  runPayoutJob,
  type PayoutJobDeps,
} from './payout.job.js';

const NOW = new Date('2026-05-18T08:00:00.000Z'); // 03:00 CDT
const DISP_A = '01935f3d-0000-7000-8000-0000000000a1';
const DISP_NO_BANK = '01935f3d-0000-7000-8000-0000000000a3';
const DRIVER_1 = '01935f3d-0000-7000-8000-0000000000d1';

function makePayout(overrides: Partial<Payout>): Payout {
  return {
    id: '01935f3d-0000-7000-8000-000000000f01',
    recipientType: 'dispensary',
    recipientId: DISP_A,
    periodStart: '2026-05-15',
    periodEnd: '2026-05-18',
    grossCents: 10_000,
    feesCents: 0,
    netCents: 10_000,
    aeropayPayoutRef: null,
    status: 'pending',
    scheduledFor: '2026-05-18',
    initiatedAt: null,
    completedAt: null,
    failureReason: null,
    dispatchBankAccountRef: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  child: () => silentLogger,
} as unknown as Logger;

class FakePayouts {
  rows: Payout[] = [];
  released: Array<{ id: string; reason: string }> = [];

  listCalls = 0;

  listStalePending = (
    createdBefore: Date,
    limit: number,
    after: { readonly createdAt: Date; readonly id: string } | null = null,
  ): Promise<readonly Payout[]> => {
    this.listCalls += 1;
    const key = (r: { readonly createdAt: Date; readonly id: string }): string =>
      `${r.createdAt.toISOString()}|${r.id}`;
    return Promise.resolve(
      this.rows
        .filter((r) => r.status === 'pending' && r.createdAt < createdBefore)
        .sort((a, b) => key(a).localeCompare(key(b)))
        .filter((r) => after === null || key(r) > key(after))
        .slice(0, limit),
    );
  };

  pinDispatchBankAccount = (id: string, bankAccountRef: string): Promise<Payout | null> => {
    const row = this.rows.find((r) => r.id === id);
    if (row?.status !== 'pending') return Promise.resolve(null);
    row.dispatchBankAccountRef ??= bankAccountRef;
    return Promise.resolve(row);
  };

  transitionStatus = (
    id: string,
    from: readonly PayoutStatus[],
    to: PayoutStatus,
    patch: Partial<Payout> = {},
  ): Promise<Payout | null> => {
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined || !from.includes(row.status)) return Promise.resolve(null);
    Object.assign(row, patch, { status: to });
    return Promise.resolve(row);
  };

  failAndRelease = (
    id: string,
    from: readonly PayoutStatus[],
    reason: string,
  ): Promise<Payout | null> => {
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined || !from.includes(row.status)) return Promise.resolve(null);
    row.status = 'failed';
    this.released.push({ id, reason });
    return Promise.resolve(row);
  };
}

class FakeAeropay {
  calls: CreatePayoutInput[] = [];
  failWith: Error | null = null;
  createPayout = (input: CreatePayoutInput): Promise<AeropayPayout> => {
    this.calls.push(input);
    if (this.failWith !== null) return Promise.reject(this.failWith);
    return Promise.resolve({
      id: `po_${String(this.calls.length)}`,
      status: 'pending',
      amountCents: input.amountCents,
      bankAccountId: input.bankAccountId,
      recipientRef: input.recipientRef,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      createdAt: NOW,
    });
  };
}

interface Rig {
  deps: PayoutJobDeps;
  payouts: FakePayouts;
  aeropay: FakeAeropay;
  claims: Map<string, PayoutClaim | Error>;
  recipients: Array<{ recipientType: PayoutRecipient; recipientId: string }>;
}

function build(): Rig {
  const payouts = new FakePayouts();
  const aeropay = new FakeAeropay();
  const claims = new Map<string, PayoutClaim | Error>();
  const recipients: Rig['recipients'] = [];
  const banks = new Map<string, string | null>([
    [DISP_A, 'ba_disp_a'],
    [DISP_NO_BANK, null],
    [DRIVER_1, 'ba_driver_1'],
  ]);
  const deps: PayoutJobDeps = {
    dispensaries: {
      findById: (id: string) =>
        Promise.resolve(
          banks.has(id)
            ? ({ id, aeropayAccountRef: banks.get(id) ?? null } as unknown as Dispensary)
            : null,
        ),
    },
    drivers: {
      findByUserId: (id: string) =>
        Promise.resolve(
          banks.has(id)
            ? ({ aeropayAccountRef: banks.get(id) ?? null } as unknown as Driver)
            : null,
        ),
    },
    payouts,
    ledger: { listRecipientsWithUnpaidEntries: () => Promise.resolve(recipients) },
    claimPayout: (input) => {
      const claim = claims.get(input.recipientId) ?? { kind: 'nothing', netCents: 0 };
      if (claim instanceof Error) return Promise.reject(claim);
      if (claim.kind === 'created') payouts.rows.push(claim.payout);
      return Promise.resolve(claim);
    },
    aeropay,
    logger: silentLogger,
  };
  return { deps, payouts, aeropay, claims, recipients };
}

describe('runPayoutJob', () => {
  it('claims the unpaid balance and dispatches it with a row-derived body and payout:<id> key', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'dispensary', recipientId: DISP_A });
    const payout = makePayout({ netCents: 7_500 });
    rig.claims.set(DISP_A, { kind: 'created', payout, entryCount: 3 });

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.dispensaries.dispatched).toBe(1);
    expect(rig.aeropay.calls[0]).toMatchObject({
      bankAccountId: 'ba_disp_a',
      amountCents: 7_500,
      recipientRef: `dispensary:${DISP_A}`,
      idempotencyKey: `payout:${payout.id}`,
      periodStart: new Date('2026-05-15T00:00:00.000Z'),
      periodEnd: new Date('2026-05-18T00:00:00.000Z'),
    });
    expect(rig.payouts.rows[0]).toMatchObject({ status: 'processing', aeropayPayoutRef: 'po_1' });
  });

  it('carries a non-positive balance forward without creating a payout (M-3)', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'dispensary', recipientId: DISP_A });
    rig.claims.set(DISP_A, { kind: 'nothing', netCents: -2_500 });

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.dispensaries.carriedForward).toBe(1);
    expect(rig.aeropay.calls).toHaveLength(0);
  });

  it('skips a recipient without a bank and leaves its earnings unpaid (no stranded pending row)', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'dispensary', recipientId: DISP_NO_BANK });
    rig.claims.set(DISP_NO_BANK, { kind: 'created', payout: makePayout({}), entryCount: 1 });

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.dispensaries.skippedNoBank).toBe(1);
    expect(rig.payouts.rows).toHaveLength(0);
  });

  it('fails and releases on a definitive Aeropay rejection', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'driver', recipientId: DRIVER_1 });
    rig.claims.set(DRIVER_1, {
      kind: 'created',
      payout: makePayout({ recipientType: 'driver', recipientId: DRIVER_1 }),
      entryCount: 2,
    });
    rig.aeropay.failWith = new PaymentError('PAYMENT_DECLINED', 'bank closed', {}, 402);

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.drivers.failed).toBe(1);
    expect(rig.payouts.released).toHaveLength(1);
  });

  it('leaves the payout pending on an indeterminate Aeropay error (no release, no double pay)', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'dispensary', recipientId: DISP_A });
    rig.claims.set(DISP_A, { kind: 'created', payout: makePayout({}), entryCount: 1 });
    rig.aeropay.failWith = new ExternalServiceError('aeropay', 'socket hang up');

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.dispensaries.pendingRetry).toBe(1);
    expect(rig.payouts.released).toHaveLength(0);
    expect(rig.payouts.rows[0]?.status).toBe('pending');
  });

  it('isolates a recipient whose claim throws and keeps paying the others (M-26)', async () => {
    const rig = build();
    rig.recipients.push(
      { recipientType: 'dispensary', recipientId: DISP_A },
      { recipientType: 'driver', recipientId: DRIVER_1 },
    );
    rig.claims.set(DISP_A, new Error('deadlock detected'));
    rig.claims.set(DRIVER_1, {
      kind: 'created',
      payout: makePayout({ id: 'p-driver', recipientType: 'driver', recipientId: DRIVER_1 }),
      entryCount: 1,
    });

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.dispensaries.errors).toBe(1);
    expect(summary.drivers.dispatched).toBe(1);
  });

  it('re-dispatches a stale pending payout with the same idempotency key (crash recovery, M-26)', async () => {
    const rig = build();
    const stale = makePayout({
      id: 'p-stale',
      createdAt: new Date(NOW.getTime() - (STALE_PENDING_MINUTES + 1) * 60_000),
    });
    const fresh = makePayout({ id: 'p-fresh', createdAt: NOW });
    rig.payouts.rows.push(stale, fresh);

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.stalePending).toMatchObject({ scanned: 1, dispatched: 1 });
    expect(rig.aeropay.calls.map((c) => c.idempotencyKey)).toEqual(['payout:p-stale']);
    expect(stale.status).toBe('processing');
    expect(fresh.status).toBe('pending');
  });

  it('keeps a stale pending payout whose recipient still has no bank', async () => {
    const rig = build();
    rig.payouts.rows.push(
      makePayout({
        id: 'p-nobank',
        recipientId: DISP_NO_BANK,
        createdAt: new Date(NOW.getTime() - 60 * 60_000),
      }),
    );

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.stalePending).toMatchObject({ scanned: 1, stillPending: 1, dispatched: 0 });
    expect(rig.aeropay.calls).toHaveLength(0);
  });

  it('retries a stale payout on the bank it was first sent to, not a re-linked one (M-26)', async () => {
    const rig = build();
    const stale = makePayout({
      id: 'p-pinned',
      dispatchBankAccountRef: 'ba_old_account',
      createdAt: new Date(NOW.getTime() - 60 * 60_000),
    });
    rig.payouts.rows.push(stale);

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.stalePending).toMatchObject({ dispatched: 1 });
    expect(rig.aeropay.calls[0]).toMatchObject({
      bankAccountId: 'ba_old_account',
      idempotencyKey: 'payout:p-pinned',
    });
  });

  it('pins the bank on first dispatch so a later retry reuses it', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'dispensary', recipientId: DISP_A });
    const payout = makePayout({ id: 'p-first' });
    rig.claims.set(DISP_A, { kind: 'created', payout, entryCount: 1 });
    rig.aeropay.failWith = new ExternalServiceError('aeropay', 'timeout');

    await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(payout.status).toBe('pending');
    expect(payout.dispatchBankAccountRef).toBe('ba_disp_a');
  });

  it('treats a 422 on a retried key as indeterminate: no release, no re-pay (M-26)', async () => {
    const rig = build();
    const stale = makePayout({
      id: 'p-conflict',
      dispatchBankAccountRef: 'ba_disp_a',
      createdAt: new Date(NOW.getTime() - 60 * 60_000),
    });
    rig.payouts.rows.push(stale);
    rig.aeropay.failWith = new PaymentError(
      'PAYMENT_DECLINED',
      'Aeropay rejected the payment request',
      { status: 422 },
      402,
    );

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.stalePending).toMatchObject({ stillPending: 1, failed: 0 });
    expect(rig.payouts.released).toHaveLength(0);
    expect(stale.status).toBe('pending');
  });

  it('still fails and releases a 422 on a payout that was never sent before', async () => {
    const rig = build();
    rig.payouts.rows.push(
      makePayout({ id: 'p-new', createdAt: new Date(NOW.getTime() - 60 * 60_000) }),
    );
    rig.aeropay.failWith = new PaymentError('PAYMENT_DECLINED', 'bad', { status: 422 }, 402);

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.stalePending).toMatchObject({ failed: 1 });
    expect(rig.payouts.released).toHaveLength(1);
  });

  it('walks every stale page so rows stuck without a bank cannot starve the rest (Workers L1)', async () => {
    const rig = build();
    const old = NOW.getTime() - 60 * 60_000;
    for (let i = 0; i < STALE_PENDING_PAGE_SIZE; i += 1) {
      rig.payouts.rows.push(
        makePayout({
          id: `p-nobank-${String(i).padStart(4, '0')}`,
          recipientId: DISP_NO_BANK,
          createdAt: new Date(old - 1_000),
        }),
      );
    }
    const behind = makePayout({ id: 'p-behind', createdAt: new Date(old) });
    rig.payouts.rows.push(behind);

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(rig.payouts.listCalls).toBe(2);
    expect(summary.stalePending).toMatchObject({
      scanned: STALE_PENDING_PAGE_SIZE + 1,
      stillPending: STALE_PENDING_PAGE_SIZE,
      dispatched: 1,
    });
    expect(behind.status).toBe('processing');
  });

  it('leaves the payout pending when another writer moved it before the bank pin', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'dispensary', recipientId: DISP_A });
    rig.claims.set(DISP_A, { kind: 'created', payout: makePayout({}), entryCount: 1 });
    rig.payouts.pinDispatchBankAccount = () => Promise.resolve(null);

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.dispensaries.pendingRetry).toBe(1);
    expect(rig.aeropay.calls).toHaveLength(0);
  });

  it('counts the dispatch even when the row left pending before the ref was recorded', async () => {
    const rig = build();
    rig.recipients.push({ recipientType: 'dispensary', recipientId: DISP_A });
    rig.claims.set(DISP_A, { kind: 'created', payout: makePayout({}), entryCount: 1 });
    rig.payouts.transitionStatus = () => Promise.resolve(null);

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.dispensaries.dispatched).toBe(1);
    expect(rig.aeropay.calls).toHaveLength(1);
  });

  it('counts a stale payout whose re-dispatch throws as an error and keeps sweeping', async () => {
    const rig = build();
    const stale = makePayout({
      id: 'p-stale-throws',
      createdAt: new Date(NOW.getTime() - (STALE_PENDING_MINUTES + 1) * 60_000),
    });
    rig.payouts.rows.push(stale);
    rig.payouts.pinDispatchBankAccount = () => Promise.reject(new Error('lock timeout'));

    const summary = await runPayoutJob({ now: NOW, deps: rig.deps });

    expect(summary.stalePending).toMatchObject({ scanned: 1, errors: 1, dispatched: 0 });
    expect(stale.status).toBe('pending');
  });
});
