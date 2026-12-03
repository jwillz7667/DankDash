/**
 * Unit tests for DriverCashoutService (C-2).
 *
 * The driver ledger is the source of truth: available = unpaid driver ledger
 * entries (credits - debits). A cashout takes the recipient lock, checks that
 * balance, inserts a pending payout AND a ledger debit tagged with it, and
 * only then calls the gateway. A gateway failure fails-and-releases the payout
 * so the balance is restored.
 *
 * Repos are hand-rolled fakes; the real locking and allocation SQL is covered
 * by the db integration suite (payments-ledger.test.ts) and the API payouts
 * integration suite.
 */
import { PaymentError, ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  DriverCashoutService,
  type AeropayDriverPayoutGateway,
  type DriverCashoutScopedRepos,
} from './driver-cashout.service.js';
import type {
  Database,
  LedgerEntriesRepository,
  LedgerEntry,
  NewLedgerEntry,
  NewPayout,
  Payout,
  PayoutRecipient,
  PayoutStatus,
  PayoutsRepository,
} from '@dankdash/db';

const DRIVER_USER_ID = '01935f3d-0000-7000-8000-0000000006a1';
const PIN_NOW = new Date('2026-05-19T20:30:00.000Z');

function entry(overrides: Partial<LedgerEntry>): LedgerEntry {
  return {
    id: `le-${Math.random().toString(36).slice(2)}`,
    orderId: null,
    payoutId: null,
    refundId: null,
    accountType: 'driver',
    accountRef: DRIVER_USER_ID,
    debitCents: 0,
    creditCents: 0,
    description: 'test',
    occurredAt: PIN_NOW,
    createdAt: PIN_NOW,
    ...overrides,
  };
}

class FakeLedger {
  rows: LedgerEntry[] = [];
  listUnpaidForRecipient = (
    _type: PayoutRecipient,
    recipientId: string,
  ): Promise<readonly LedgerEntry[]> =>
    Promise.resolve(this.rows.filter((r) => r.accountRef === recipientId));
  recordTransaction = (
    entries: readonly (Omit<NewLedgerEntry, 'id'> & { readonly id?: string })[],
  ): Promise<readonly LedgerEntry[]> => {
    const rows = entries.map((e) =>
      entry({
        payoutId: e.payoutId ?? null,
        accountType: e.accountType,
        accountRef: e.accountRef ?? null,
        debitCents: e.debitCents ?? 0,
        creditCents: e.creditCents ?? 0,
        description: e.description,
      }),
    );
    this.rows.push(...rows);
    return Promise.resolve(rows);
  };
}

class FakePayouts {
  rows: Payout[] = [];
  lockCalls: Array<{ type: PayoutRecipient; id: string }> = [];
  released: string[] = [];
  transitions: Array<{ id: string; to: PayoutStatus }> = [];
  constructor(private readonly ledger: FakeLedger) {}

  /** Driver bank on file, as `recipientBankAccountRef` would read it. */
  bankOnFile: string | null = 'ba_driver_on_file';

  recipientBankAccountRef = (): Promise<string | null> => Promise.resolve(this.bankOnFile);

  lockRecipient = (type: PayoutRecipient, id: string): Promise<void> => {
    this.lockCalls.push({ type, id });
    return Promise.resolve();
  };

  create = (input: Omit<NewPayout, 'id'>): Promise<Payout> => {
    const row: Payout = {
      id: `01935f3d-0000-7000-8000-${String(this.rows.length + 1).padStart(12, '0')}`,
      recipientType: input.recipientType,
      recipientId: input.recipientId,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      grossCents: input.grossCents,
      feesCents: input.feesCents ?? 0,
      netCents: input.netCents,
      aeropayPayoutRef: null,
      status: input.status ?? 'pending',
      scheduledFor: input.scheduledFor,
      initiatedAt: null,
      completedAt: null,
      failureReason: null,
      dispatchBankAccountRef: input.dispatchBankAccountRef ?? null,
      createdAt: PIN_NOW,
      updatedAt: PIN_NOW,
    };
    this.rows.push(row);
    return Promise.resolve(row);
  };

  transitionStatus = (
    id: string,
    from: readonly PayoutStatus[],
    to: PayoutStatus,
    patch: Partial<Pick<Payout, 'aeropayPayoutRef' | 'initiatedAt'>> = {},
  ): Promise<Payout | null> => {
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined || !from.includes(row.status)) return Promise.resolve(null);
    row.status = to;
    row.aeropayPayoutRef = patch.aeropayPayoutRef ?? row.aeropayPayoutRef;
    this.transitions.push({ id, to });
    return Promise.resolve(row);
  };

  /** Mirrors the repo: fail + reverse the payout-tagged ledger legs. */
  failAndRelease = (
    id: string,
    from: readonly PayoutStatus[],
    reason: string,
  ): Promise<Payout | null> => {
    const row = this.rows.find((r) => r.id === id);
    if (row === undefined || !from.includes(row.status)) return Promise.resolve(null);
    row.status = 'failed';
    row.failureReason = reason;
    this.released.push(id);
    for (const leg of this.ledger.rows.filter((r) => r.payoutId === id)) {
      this.ledger.rows.push(
        entry({
          payoutId: id,
          accountType: leg.accountType,
          accountRef: leg.accountRef,
          debitCents: leg.creditCents,
          creditCents: leg.debitCents,
        }),
      );
    }
    return Promise.resolve(row);
  };
}

class FakeGateway implements AeropayDriverPayoutGateway {
  calls: Array<Parameters<AeropayDriverPayoutGateway['requestPayout']>[0]> = [];
  next: string | null | Error = null;
  requestPayout = (
    input: Parameters<AeropayDriverPayoutGateway['requestPayout']>[0],
  ): Promise<string | null> => {
    this.calls.push(input);
    return this.next instanceof Error ? Promise.reject(this.next) : Promise.resolve(this.next);
  };
}

function build(): {
  service: DriverCashoutService;
  ledger: FakeLedger;
  payouts: FakePayouts;
  gateway: FakeGateway;
} {
  const ledger = new FakeLedger();
  const payouts = new FakePayouts(ledger);
  const gateway = new FakeGateway();
  const db = {
    transaction: <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn({} as Database),
  } as unknown as Database;
  const service = new DriverCashoutService(
    db,
    (): DriverCashoutScopedRepos => ({
      payouts: payouts as unknown as PayoutsRepository,
      ledger: ledger as unknown as LedgerEntriesRepository,
    }),
    gateway,
    { clock: () => PIN_NOW },
  );
  return { service, ledger, payouts, gateway };
}

function driverBalance(ledger: FakeLedger): number {
  return ledger.rows
    .filter((r) => r.accountType === 'driver' && r.accountRef === DRIVER_USER_ID)
    .reduce((sum, r) => sum + r.creditCents - r.debitCents, 0);
}

describe('DriverCashoutService.requestCashout', () => {
  it.each([0, -5, 1.5])('rejects amountCents=%s with ValidationError', async (amount) => {
    const { service } = build();
    await expect(service.requestCashout(DRIVER_USER_ID, amount)).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('rejects a request above the unpaid ledger balance', async () => {
    const { service, ledger, payouts } = build();
    ledger.rows.push(entry({ creditCents: 1_000 }));

    await expect(service.requestCashout(DRIVER_USER_ID, 1_001)).rejects.toMatchObject({
      code: 'PAYMENT_AMOUNT_MISMATCH',
      statusCode: 422,
      details: { availableCents: 1_000 },
    });
    expect(payouts.rows).toHaveLength(0);
  });

  it('takes the recipient lock, persists a pending payout and debits the driver ledger', async () => {
    const { service, ledger, payouts, gateway } = build();
    ledger.rows.push(entry({ creditCents: 5_000 }));

    const res = await service.requestCashout(DRIVER_USER_ID, 3_000);

    expect(payouts.lockCalls).toEqual([{ type: 'driver', id: DRIVER_USER_ID }]);
    expect(res).toMatchObject({ amountCents: 3_000, status: 'pending', aeropayPayoutRef: null });
    expect(payouts.rows[0]).toMatchObject({
      status: 'pending',
      netCents: 3_000,
      periodStart: '2026-05-19',
      periodEnd: '2026-05-19',
    });
    const debit = ledger.rows.find((r) => r.payoutId === payouts.rows[0]?.id && r.debitCents > 0);
    expect(debit).toMatchObject({ accountType: 'driver', debitCents: 3_000 });
    // The nightly job sees only what is left.
    expect(driverBalance(ledger)).toBe(2_000);
    expect(gateway.calls[0]).toMatchObject({
      payoutId: payouts.rows[0]?.id,
      amountCents: 3_000,
      periodStart: new Date('2026-05-19T00:00:00.000Z'),
      bankAccountId: 'ba_driver_on_file',
    });
    // Pinned on the row so the sweeper's retry sends the same body (M-26).
    expect(payouts.rows[0]?.dispatchBankAccountRef).toBe('ba_driver_on_file');
  });

  it('omits the bank account when the driver has none on file', async () => {
    const { service, ledger, payouts, gateway } = build();
    payouts.bankOnFile = null;
    ledger.rows.push(entry({ creditCents: 5_000 }));

    await service.requestCashout(DRIVER_USER_ID, 1_000);

    expect(payouts.rows[0]?.dispatchBankAccountRef).toBeNull();
    expect(gateway.calls[0]).not.toHaveProperty('bankAccountId');
  });

  it('a second cashout cannot spend what the first already debited (no double pay)', async () => {
    const { service, ledger } = build();
    ledger.rows.push(entry({ creditCents: 5_000 }));

    await service.requestCashout(DRIVER_USER_ID, 4_000);
    await expect(service.requestCashout(DRIVER_USER_ID, 4_000)).rejects.toBeInstanceOf(
      PaymentError,
    );
    expect(driverBalance(ledger)).toBe(1_000);
  });

  it('moves the payout to processing when the live gateway returns a ref', async () => {
    const { service, ledger, gateway, payouts } = build();
    ledger.rows.push(entry({ creditCents: 5_000 }));
    gateway.next = 'aeropay_payout_1';

    const res = await service.requestCashout(DRIVER_USER_ID, 5_000);

    expect(res).toMatchObject({ status: 'processing', aeropayPayoutRef: 'aeropay_payout_1' });
    expect(payouts.transitions).toEqual([{ id: payouts.rows[0]?.id, to: 'processing' }]);
  });

  it('fails the payout and restores the balance when the gateway throws', async () => {
    const { service, ledger, gateway, payouts } = build();
    ledger.rows.push(entry({ creditCents: 5_000 }));
    gateway.next = new PaymentError('PAYMENT_METHOD_INVALID', 'no bank', {}, 422);

    await expect(service.requestCashout(DRIVER_USER_ID, 5_000)).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_INVALID',
    });
    expect(payouts.rows[0]?.status).toBe('failed');
    expect(payouts.released).toEqual([payouts.rows[0]?.id]);
    expect(driverBalance(ledger)).toBe(5_000);
  });

  it('keeps the payout pending (balance still reserved) on an indeterminate gateway error', async () => {
    const { service, ledger, gateway, payouts } = build();
    ledger.rows.push(entry({ creditCents: 5_000 }));
    gateway.next = new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', 'timeout', {}, 502);

    const res = await service.requestCashout(DRIVER_USER_ID, 5_000);

    // The request may have reached Aeropay: never release, let the sweeper retry
    // under the same idempotency key.
    expect(res.status).toBe('pending');
    expect(payouts.rows[0]?.status).toBe('pending');
    expect(payouts.released).toHaveLength(0);
    expect(driverBalance(ledger)).toBe(0);
  });
});
