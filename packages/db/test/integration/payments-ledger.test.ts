/**
 * Payments remediation (2026-12-02 audit) against a real Postgres:
 *
 *   - C-2   driver cashout debit + nightly claim cannot pay the same earnings
 *   - H-10  failed-order reversal: void unsettled, refund settled, idempotent
 *   - H-11  webhook claim lifecycle (failed / stale claims are reclaimed)
 *   - H-14  unpaid-entry allocation; failAndRelease returns entries
 *   - M-7   refund finalize compare-and-set, concurrent reversal refunds once
 *   - M-8   proportional reversal legs
 *   - M-9   forward-only payment status compare-and-set
 *   - Payments M9  held driver earnings assigned on delivery
 *   - L-7   promo redemption release
 *   - 0031  migration backfill of legacy payouts
 */
import { readFile } from 'node:fs/promises';
import { PaymentError } from '@dankdash/types';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHECKOUT_CHARGE_TIMEOUT_MS,
  CHECKOUT_OUTCOME_UNKNOWN_CODE,
  CHECKOUT_PENDING_PROVIDER_REF_PREFIX,
  LedgerEntriesRepository,
  PaymentTransactionsRepository,
  PayoutsRepository,
  PromoRedemptionsRepository,
  RefundsRepository,
  WebhookEventsProcessedRepository,
  assignHeldDriverEarnings,
  claimUnpaidEntriesForPayout,
  finalizeRefund,
  newId,
  retryPendingRefund,
  reverseFailedOrderPayment,
  stableUuid,
  truncateIncludingAppendOnly,
  type FailedOrderReversalCursor,
  type PaymentReversalGateway,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const ALICE = stableUuid('user', 'customer-1');
const DEREK = stableUuid('user', 'customer-4');
const DRIVER_USER = stableUuid('user', 'driver-1');
const MPLS = stableUuid('dispensary', 'mpls');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');
const NOW = new Date('2026-05-18T08:00:00.000Z');

// subtotal 10000, cannabis 1000, sales 756, delivery 500, tip 300 → 12556
const TOTAL = 12_556;

class FakeGateway implements PaymentReversalGateway {
  refunds: string[] = [];
  cancels: string[] = [];
  failRefund = false;
  /** Error thrown when `failRefund` is set; defaults to an indeterminate 5xx. */
  refundError: Error = new PaymentError(
    'PAYMENT_PROVIDER_UNAVAILABLE',
    'Aeropay returned an unexpected status',
    { status: 503 },
    502,
  );
  failCancel = false;
  refundPayment = (input: {
    readonly idempotencyKey: string;
  }): Promise<{ readonly id: string }> => {
    this.refunds.push(input.idempotencyKey);
    if (this.failRefund) return Promise.reject(this.refundError);
    return Promise.resolve({ id: `re_${input.idempotencyKey}` });
  };
  cancelPayment = (paymentId: string): Promise<{ readonly id: string }> => {
    this.cancels.push(paymentId);
    if (this.failCancel) return Promise.reject(new Error('already settled'));
    return Promise.resolve({ id: paymentId });
  };
}

async function insertOrder(opts: {
  readonly status?: string;
  readonly driverId?: string | null;
}): Promise<string> {
  const pool = getPool();
  const shortCode = `PL${String(Math.floor(Math.random() * 1_000_000))}`;
  const [row] = await pool.sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id, status, driver_id,
      subtotal_cents, cannabis_tax_cents, sales_tax_cents,
      delivery_fee_cents, driver_tip_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    ) VALUES (
      ${shortCode}, ${ALICE}, ${MPLS}, ${ADDR_ALICE},
      ${opts.status ?? 'delivered'}::order_status, ${opts.driverId ?? null},
      10000, 1000, 756, 500, 300, ${TOTAL},
      '{}'::jsonb, '{}'::jsonb
    ) RETURNING id
  `;
  if (row === undefined) throw new Error('order insert returned no row');
  return row.id;
}

async function insertPayment(orderId: string, status: string): Promise<string> {
  const payments = new PaymentTransactionsRepository(getPool().db);
  const row = await payments.create({
    orderId,
    provider: 'aeropay',
    providerRef: `pay_${newId()}`,
    amountCents: TOTAL,
    status: status as 'initiated',
  });
  return row.id;
}

/** A checkout charge row still carrying its `pending:` placeholder ref. */
async function insertPendingCheckoutCharge(orderId: string, initiatedAt: Date): Promise<string> {
  const payments = new PaymentTransactionsRepository(getPool().db);
  const id = newId();
  const row = await payments.create({
    id,
    orderId,
    provider: 'aeropay',
    providerRef: `${CHECKOUT_PENDING_PROVIDER_REF_PREFIX}${id}`,
    amountCents: TOTAL,
    status: 'initiated',
    initiatedAt,
  });
  return row.id;
}

/** The settlement legs the API writes for the sample order (distributed). */
async function settle(orderId: string, driverRef: string | null): Promise<void> {
  const ledger = new LedgerEntriesRepository(getPool().db);
  const at = NOW;
  await ledger.recordTransaction([
    {
      orderId,
      accountType: 'aeropay_clearing',
      debitCents: TOTAL,
      description: 'clear',
      occurredAt: at,
    },
    {
      orderId,
      accountType: 'customer',
      accountRef: ALICE,
      creditCents: TOTAL,
      description: 'paid',
      occurredAt: at,
    },
    {
      orderId,
      accountType: 'customer',
      accountRef: ALICE,
      debitCents: TOTAL,
      description: 'dist',
      occurredAt: at,
    },
    {
      orderId,
      accountType: 'dispensary',
      accountRef: MPLS,
      creditCents: 8_500,
      description: 'share',
      occurredAt: at,
    },
    {
      orderId,
      accountType: 'platform_revenue',
      creditCents: 1_500,
      description: 'fee',
      occurredAt: at,
    },
    { orderId, accountType: 'cannabis_tax', creditCents: 1_000, description: 'ct', occurredAt: at },
    { orderId, accountType: 'sales_tax', creditCents: 756, description: 'st', occurredAt: at },
    {
      orderId,
      accountType: 'driver',
      accountRef: driverRef,
      creditCents: 800,
      description: 'driver',
      occurredAt: at,
    },
  ]);
}

async function netFor(orderId: string, accountType: string): Promise<number> {
  const [row] = await getPool().sql<{ net: string }[]>`
    SELECT COALESCE(SUM(credit_cents) - SUM(debit_cents), 0)::text AS net
    FROM ledger_entries WHERE order_id = ${orderId} AND account_type = ${accountType}::ledger_account_type
  `;
  return Number(row?.net ?? '0');
}

describe('payments remediation — integration', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 120_000);

  beforeEach(async () => {
    await truncateIncludingAppendOnly(
      getPool().sql,
      'TRUNCATE TABLE refunds, payout_ledger_allocations, payouts, ledger_entries, payment_transactions CASCADE',
    );
  });

  describe('PaymentTransactionsRepository.updateStatus (M-9)', () => {
    it('is forward-only: a late authorized never regresses a settled row', async () => {
      const orderId = await insertOrder({});
      const id = await insertPayment(orderId, 'initiated');
      const repo = new PaymentTransactionsRepository(getPool().db);

      expect((await repo.updateStatus(id, 'settled'))?.status).toBe('settled');
      expect(await repo.updateStatus(id, 'authorized')).toBeNull();
      expect(await repo.updateStatus(id, 'failed')).toBeNull();
      expect((await repo.findById(id))?.status).toBe('settled');
      expect((await repo.updateStatus(id, 'partially_refunded'))?.status).toBe(
        'partially_refunded',
      );
      expect((await repo.updateStatus(id, 'refunded'))?.status).toBe('refunded');
      expect(await repo.updateStatus(id, 'initiated')).toBeNull();
    });

    it('flagForReview keeps the first timestamp and the latest reason', async () => {
      const orderId = await insertOrder({});
      const id = await insertPayment(orderId, 'authorized');
      const repo = new PaymentTransactionsRepository(getPool().db);
      const first = new Date('2026-05-18T01:00:00.000Z');

      await repo.flagForReview(id, 'payment_failed_after_accept', first);
      const row = await repo.flagForReview(id, 'second', new Date('2026-05-19T00:00:00.000Z'));

      expect(row?.reviewRequiredAt?.toISOString()).toBe(first.toISOString());
      expect(row?.reviewReason).toBe('second');
    });
  });

  describe('payout allocation (C-2, H-14)', () => {
    it('a cashout debit nets against the nightly claim; failAndRelease restores it', async () => {
      const db = getPool().db;
      const ledger = new LedgerEntriesRepository(db);
      const payouts = new PayoutsRepository(db);
      await ledger.recordTransaction([
        { accountType: 'driver', accountRef: DRIVER_USER, creditCents: 5_000, description: 'tips' },
        { accountType: 'platform_revenue', debitCents: 5_000, description: 'offset' },
      ]);
      // Driver cashes out 3000 (what DriverCashoutService writes).
      const cashout = await payouts.create({
        recipientType: 'driver',
        recipientId: DRIVER_USER,
        periodStart: '2026-05-18',
        periodEnd: '2026-05-18',
        grossCents: 3_000,
        netCents: 3_000,
        scheduledFor: '2026-05-18',
      });
      await ledger.recordTransaction([
        {
          payoutId: cashout.id,
          accountType: 'driver',
          accountRef: DRIVER_USER,
          debitCents: 3_000,
          description: 'cashout',
        },
        {
          payoutId: cashout.id,
          accountType: 'aeropay_clearing',
          creditCents: 3_000,
          description: 'cashout clearing',
        },
      ]);

      const claim = await claimUnpaidEntriesForPayout(db, {
        recipientType: 'driver',
        recipientId: DRIVER_USER,
        now: NOW,
      });
      expect(claim.kind === 'created' ? claim.payout.netCents : null).toBe(2_000);
      // Nothing left for a second claim or a second cashout.
      expect((await ledger.listUnpaidForRecipient('driver', DRIVER_USER)).length).toBe(0);

      // The cashout fails upstream: its debit is reversed, and the reversal is
      // a new unpaid credit the next run pays.
      expect(await payouts.failAndRelease(cashout.id, ['pending'], 'bank closed')).not.toBeNull();
      expect(await payouts.failAndRelease(cashout.id, ['pending'], 'again')).toBeNull();
      const unpaid = await ledger.listUnpaidForRecipient('driver', DRIVER_USER);
      expect(unpaid.reduce((s, e) => s + e.creditCents - e.debitCents, 0)).toBe(3_000);

      // The nightly payout fails too: its allocations are released.
      if (claim.kind !== 'created') throw new Error('expected a created claim');
      await payouts.failAndRelease(claim.payout.id, ['pending'], 'declined');
      const all = await ledger.listUnpaidForRecipient('driver', DRIVER_USER);
      expect(all.reduce((s, e) => s + e.creditCents - e.debitCents, 0)).toBe(5_000);
    });

    it('listRecipientsWithUnpaidEntries maps refund_reserve to the dispensary', async () => {
      const ledger = new LedgerEntriesRepository(getPool().db);
      await ledger.recordTransaction([
        { accountType: 'refund_reserve', accountRef: MPLS, debitCents: 100, description: 'r' },
        { accountType: 'customer', accountRef: ALICE, creditCents: 100, description: 'c' },
      ]);
      expect(await ledger.listRecipientsWithUnpaidEntries()).toEqual([
        { recipientType: 'dispensary', recipientId: MPLS },
      ]);
    });
  });

  describe('WebhookEventsProcessedRepository.claim (H-11)', () => {
    it('reclaims failed and stale claims, never a processed or fresh one', async () => {
      const repo = new WebhookEventsProcessedRepository(getPool().db);
      const eventId = `evt_${newId()}`;
      const base = {
        eventId,
        provider: 'aeropay',
        eventType: 'payment.settled',
        expiresAt: new Date(Date.now() + 86_400_000),
        staleAfterMs: 300_000,
      };

      expect((await repo.claim(base)).claimed).toBe(true);
      // A concurrent redelivery while the first attempt runs is not claimed.
      expect((await repo.claim(base)).claimed).toBe(false);
      await repo.markFailed(eventId, 'db blip');
      const retry = await repo.claim(base);
      expect(retry.claimed).toBe(true);
      expect((await repo.findByEventId(eventId))?.attempts).toBe(2);
      // Abandoned mid-handler: reclaimed once stale.
      expect((await repo.claim({ ...base, now: new Date(Date.now() + 600_000) })).claimed).toBe(
        true,
      );
      await repo.markProcessed(eventId);
      expect((await repo.claim(base)).claimed).toBe(false);
      expect((await repo.findByEventId(eventId))?.status).toBe('processed');
    });
  });

  describe('failed-order reversal (H-10, M-7, M-8)', () => {
    it('voids an unsettled payment once', async () => {
      const orderId = await insertOrder({ status: 'canceled' });
      const paymentId = await insertPayment(orderId, 'authorized');
      const gateway = new FakeGateway();
      const deps = { db: getPool().db, gateway };

      const first = await reverseFailedOrderPayment(deps, {
        paymentTransactionId: paymentId,
        initiatedByUserId: null,
      });
      const second = await reverseFailedOrderPayment(deps, {
        paymentTransactionId: paymentId,
        initiatedByUserId: null,
      });

      expect(first.kind).toBe('canceled');
      expect(second.kind).toBe('not_reversible');
      expect(gateway.cancels).toHaveLength(1);
    });

    it('fails a stale pending: checkout charge as outcome unknown, without calling Aeropay', async () => {
      // A stale `pending:` row is what a checkout leaves when it crashed after
      // Aeropay's createPayment succeeded and before the real id was recorded.
      // It must stay findable by the webhook's order_ref fallback, so a late
      // Aeropay payment for it is reversed instead of silently kept.
      const orderId = await insertOrder({ status: 'canceled' });
      const now = new Date();
      const paymentId = await insertPendingCheckoutCharge(
        orderId,
        new Date(now.getTime() - CHECKOUT_CHARGE_TIMEOUT_MS - 1_000),
      );
      const gateway = new FakeGateway();
      const deps = { db: getPool().db, gateway };

      const first = await reverseFailedOrderPayment(deps, {
        paymentTransactionId: paymentId,
        initiatedByUserId: null,
        now,
      });
      const second = await reverseFailedOrderPayment(deps, {
        paymentTransactionId: paymentId,
        initiatedByUserId: null,
        now,
      });

      expect(first.kind).toBe('pending_charge_outcome_unknown');
      expect(second.kind).toBe('not_reversible');
      expect(gateway.cancels).toEqual([]);
      expect(gateway.refunds).toEqual([]);
      const payments = new PaymentTransactionsRepository(getPool().db);
      const row = await payments.findById(paymentId);
      expect(row?.status).toBe('failed');
      expect(row?.failureCode).toBe(CHECKOUT_OUTCOME_UNKNOWN_CODE);
      expect(row?.failedAt).not.toBeNull();
      expect((await payments.findOutcomeUnknownCheckoutCharge(orderId))?.id).toBe(paymentId);
    });

    it('does not fail a pending charge whose real Aeropay id was recorded meanwhile', async () => {
      const orderId = await insertOrder({ status: 'canceled' });
      const paymentId = await insertPendingCheckoutCharge(
        orderId,
        new Date(Date.now() - CHECKOUT_CHARGE_TIMEOUT_MS - 1_000),
      );
      const payments = new PaymentTransactionsRepository(getPool().db);
      const pending = await payments.findById(paymentId);
      // A slow checkout records the accepted charge's real id after the
      // reversal read the row but before it writes.
      await payments.adoptProviderRef(paymentId, pending?.providerRef ?? '', 'pay_real_late');

      const failed = await payments.failStalePendingCheckoutCharge(paymentId, {
        failedAt: new Date(),
        failureReason: 'stale',
      });

      expect(failed).toBeNull();
      const row = await payments.findById(paymentId);
      expect(row?.status).toBe('initiated');
      expect(row?.providerRef).toBe('pay_real_late');
    });

    it('leaves a young pending: checkout charge to the checkout charge path', async () => {
      const orderId = await insertOrder({ status: 'canceled' });
      const now = new Date();
      const paymentId = await insertPendingCheckoutCharge(orderId, new Date(now.getTime() - 1_000));
      const gateway = new FakeGateway();

      const outcome = await reverseFailedOrderPayment(
        { db: getPool().db, gateway },
        { paymentTransactionId: paymentId, initiatedByUserId: null, now },
      );

      expect(outcome.kind).toBe('charge_in_flight');
      expect(gateway.cancels).toEqual([]);
      const row = await new PaymentTransactionsRepository(getPool().db).findById(paymentId);
      expect(row?.status).toBe('initiated');
    });

    it('the sweeper lists a pending: checkout charge only once it is past the charge timeout', async () => {
      const now = new Date();
      const youngOrder = await insertOrder({ status: 'canceled' });
      const young = await insertPendingCheckoutCharge(youngOrder, new Date(now.getTime() - 1_000));
      const staleOrder = await insertOrder({ status: 'canceled' });
      const stale = await insertPendingCheckoutCharge(
        staleOrder,
        new Date(now.getTime() - CHECKOUT_CHARGE_TIMEOUT_MS - 1_000),
      );
      const realOrder = await insertOrder({ status: 'canceled' });
      const real = await insertPayment(realOrder, 'initiated');

      const listed = await new PaymentTransactionsRepository(
        getPool().db,
      ).listFailedOrderPaymentsNeedingReversal({
        quietBefore: new Date(now.getTime() + 3_600_000),
        limit: 50,
        now,
      });
      const ids = listed.map((row) => row.paymentId);

      expect(ids).toContain(stale);
      expect(ids).toContain(real);
      expect(ids).not.toContain(young);
    });

    it('leaves a delivered order alone', async () => {
      const orderId = await insertOrder({ status: 'delivered' });
      const paymentId = await insertPayment(orderId, 'settled');
      const outcome = await reverseFailedOrderPayment(
        { db: getPool().db, gateway: new FakeGateway() },
        { paymentTransactionId: paymentId, initiatedByUserId: null },
      );
      expect(outcome.kind).toBe('order_not_failed');
    });

    it('refunds a settled failed order exactly once under concurrency, with proportional legs', async () => {
      const orderId = await insertOrder({ status: 'returned_to_store', driverId: DRIVER_USER });
      const paymentId = await insertPayment(orderId, 'settled');
      await settle(orderId, DRIVER_USER);
      const gateway = new FakeGateway();
      const deps = { db: getPool().db, gateway };

      const outcomes = await Promise.all([
        reverseFailedOrderPayment(deps, {
          paymentTransactionId: paymentId,
          initiatedByUserId: null,
        }),
        reverseFailedOrderPayment(deps, {
          paymentTransactionId: paymentId,
          initiatedByUserId: null,
        }),
      ]);

      expect(outcomes.map((o) => o.kind).sort()).toEqual(['nothing_to_refund', 'refunded']);
      const refunds = await new RefundsRepository(getPool().db).listForOrder(orderId);
      expect(refunds).toHaveLength(1);
      expect(refunds[0]).toMatchObject({
        amountCents: TOTAL,
        status: 'completed',
        initiatedBy: ALICE,
      });
      // Every party's distribution is fully reversed; the dispensary reserve
      // carries its share plus the delivery fee; the customer is made whole.
      expect(await netFor(orderId, 'cannabis_tax')).toBe(0);
      expect(await netFor(orderId, 'sales_tax')).toBe(0);
      expect(await netFor(orderId, 'platform_revenue')).toBe(0);
      expect(await netFor(orderId, 'driver')).toBe(500);
      expect(await netFor(orderId, 'refund_reserve')).toBe(-(8_500 + 500));
      expect(
        (await new PaymentTransactionsRepository(getPool().db).findById(paymentId))?.status,
      ).toBe('refunded');
      // The sweeper's work list is now empty for this order.
      const work = await new PaymentTransactionsRepository(
        getPool().db,
      ).listFailedOrderPaymentsNeedingReversal({
        quietBefore: new Date(Date.now() + 3_600_000),
        limit: 50,
      });
      expect(work.find((w) => w.orderId === orderId)).toBeUndefined();
    });

    it('refunds an undistributed (settled-after-failure) order out of clearing', async () => {
      const orderId = await insertOrder({ status: 'canceled' });
      const paymentId = await insertPayment(orderId, 'settled');
      const ledger = new LedgerEntriesRepository(getPool().db);
      await ledger.recordTransaction([
        { orderId, accountType: 'aeropay_clearing', debitCents: TOTAL, description: 'clear' },
        {
          orderId,
          accountType: 'customer',
          accountRef: ALICE,
          creditCents: TOTAL,
          description: 'paid',
        },
      ]);
      const work = await new PaymentTransactionsRepository(
        getPool().db,
      ).listFailedOrderPaymentsNeedingReversal({
        quietBefore: new Date(Date.now() + 3_600_000),
        limit: 50,
      });
      expect(work.map((w) => w.paymentId)).toContain(paymentId);

      const outcome = await reverseFailedOrderPayment(
        { db: getPool().db, gateway: new FakeGateway() },
        { paymentTransactionId: paymentId, initiatedByUserId: DEREK },
      );

      expect(outcome.kind).toBe('refunded');
      expect(await netFor(orderId, 'aeropay_clearing')).toBe(-2 * TOTAL);
      expect(await netFor(orderId, 'dispensary')).toBe(0);
    });

    it('finalizeRefund leaves the refund pending on an indeterminate provider error', async () => {
      const orderId = await insertOrder({ status: 'delivered' });
      await insertPayment(orderId, 'settled');
      await settle(orderId, DRIVER_USER);
      const refunds = new RefundsRepository(getPool().db);
      const refund = await refunds.create({
        orderId,
        amountCents: 1_000,
        reasonCode: 'quality',
        initiatedBy: DEREK,
      });
      const gateway = new FakeGateway();
      gateway.failRefund = true;
      const deps = { db: getPool().db, gateway };

      await expect(finalizeRefund(deps, refund.id)).rejects.toMatchObject({
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
        details: { refundStatus: 'pending' },
      });
      const afterTimeout = await refunds.findById(refund.id);
      expect(afterTimeout?.status).toBe('pending');
      expect(afterTimeout?.finalizeAttemptedAt).not.toBeNull();
      expect(await netFor(orderId, 'refund_reserve')).toBe(0);
      // Authorized and attempted: the retry sweep may pick it up.
      const retryable = await refunds.listRetryablePending({
        createdBefore: new Date(Date.now() + 60_000),
        limit: 10,
      });
      expect(retryable.map((r) => r.id)).toEqual([refund.id]);

      // The retry reuses the same idempotency key and completes once.
      gateway.failRefund = false;
      expect((await finalizeRefund(deps, refund.id)).kind).toBe('completed');
      expect(gateway.refunds).toEqual([`refund:${refund.id}`, `refund:${refund.id}`]);
      expect((await finalizeRefund(deps, refund.id)).kind).toBe('not_pending');
      expect(await netFor(orderId, 'refund_reserve')).toBeLessThan(0);
    });

    it('finalizeRefund marks the refund failed on a definitive rejection and never writes legs', async () => {
      const orderId = await insertOrder({ status: 'delivered' });
      await insertPayment(orderId, 'settled');
      await settle(orderId, DRIVER_USER);
      const refunds = new RefundsRepository(getPool().db);
      const refund = await refunds.create({
        orderId,
        amountCents: 1_000,
        reasonCode: 'quality',
        initiatedBy: DEREK,
      });
      const gateway = new FakeGateway();
      gateway.failRefund = true;
      gateway.refundError = new PaymentError('PAYMENT_DECLINED', 'no', { status: 402 }, 402);

      await expect(finalizeRefund({ db: getPool().db, gateway }, refund.id)).rejects.toMatchObject({
        code: 'PAYMENT_DECLINED',
      });
      expect((await refunds.findById(refund.id))?.status).toBe('failed');
      expect(await netFor(orderId, 'refund_reserve')).toBe(0);
      expect((await finalizeRefund({ db: getPool().db, gateway }, refund.id)).kind).toBe(
        'not_pending',
      );
    });

    it('a staff refund awaiting approval is never picked up by the retry sweep', async () => {
      const orderId = await insertOrder({ status: 'delivered' });
      await insertPayment(orderId, 'settled');
      const refunds = new RefundsRepository(getPool().db);
      await refunds.create({
        orderId,
        amountCents: 50_000,
        reasonCode: 'quality',
        initiatedBy: DEREK,
      });
      expect(
        await refunds.listRetryablePending({
          createdBefore: new Date(Date.now() + 60_000),
          limit: 10,
        }),
      ).toEqual([]);
    });

    it('a provider timeout on the automatic refund never refunds twice across sweeps (H-10)', async () => {
      const orderId = await insertOrder({ status: 'canceled' });
      const paymentId = await insertPayment(orderId, 'settled');
      await settle(orderId, null);
      const gateway = new FakeGateway();
      gateway.failRefund = true;
      const deps = { db: getPool().db, gateway };
      const reverse = (): ReturnType<typeof reverseFailedOrderPayment> =>
        reverseFailedOrderPayment(deps, {
          paymentTransactionId: paymentId,
          initiatedByUserId: null,
        });

      const first = await reverse();
      const second = await reverse();

      expect(first.kind).toBe('refund_pending');
      expect(second.kind).toBe('refund_pending');
      const rows = await new RefundsRepository(getPool().db).listForOrder(orderId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'pending', automatic: true, amountCents: TOTAL });
      // Exactly one idempotency key was ever used.
      expect(new Set(gateway.refunds)).toEqual(new Set([`refund:${rows[0]?.id ?? ''}`]));

      // The provider recovers: the same refund completes, and nothing else is owed.
      gateway.failRefund = false;
      expect((await reverse()).kind).toBe('refunded');
      // Fully refunded: the payment row is no longer reversible at all.
      expect((await reverse()).kind).toBe('not_reversible');
      expect(new Set(gateway.refunds).size).toBe(1);
      expect(await new RefundsRepository(getPool().db).listForOrder(orderId)).toHaveLength(1);
    });

    it('a definitive refusal flags the payment once and stops creating refunds (H-10)', async () => {
      const orderId = await insertOrder({ status: 'rejected' });
      const paymentId = await insertPayment(orderId, 'settled');
      await settle(orderId, null);
      const gateway = new FakeGateway();
      gateway.failRefund = true;
      gateway.refundError = new PaymentError('PAYMENT_DECLINED', 'no', { status: 402 }, 402);
      const deps = { db: getPool().db, gateway };
      const reverse = (): ReturnType<typeof reverseFailedOrderPayment> =>
        reverseFailedOrderPayment(deps, {
          paymentTransactionId: paymentId,
          initiatedByUserId: null,
        });

      expect((await reverse()).kind).toBe('refund_rejected');
      expect(await reverse()).toEqual({ kind: 'refund_rejected', refundId: null });
      expect(gateway.refunds).toHaveLength(1);
      const rows = await new RefundsRepository(getPool().db).listForOrder(orderId);
      expect(rows.map((r) => r.status)).toEqual(['failed']);
      const payment = await new PaymentTransactionsRepository(getPool().db).findById(paymentId);
      expect(payment?.reviewReason).toBe('automatic_refund_rejected');
      const work = await new PaymentTransactionsRepository(
        getPool().db,
      ).listFailedOrderPaymentsNeedingReversal({
        quietBefore: new Date(Date.now() + 3_600_000),
        limit: 50,
      });
      expect(work.find((w) => w.orderId === orderId)).toBeUndefined();
    });

    it('retryPendingRefund completes a timed-out automatic refund under its own key, and flags a later refusal', async () => {
      const orderId = await insertOrder({ status: 'canceled' });
      const paymentId = await insertPayment(orderId, 'settled');
      await settle(orderId, null);
      const gateway = new FakeGateway();
      gateway.failRefund = true;
      const deps = { db: getPool().db, gateway };
      const pending = await reverseFailedOrderPayment(deps, {
        paymentTransactionId: paymentId,
        initiatedByUserId: null,
      });
      if (pending.kind !== 'refund_pending') throw new Error(`unexpected ${pending.kind}`);

      // Still down: stays pending.
      expect((await retryPendingRefund(deps, pending.refundId)).kind).toBe('still_pending');
      // The retried key now gets a 422 (e.g. an idempotency conflict): not
      // proof the refund failed, so it stays pending too.
      gateway.refundError = new PaymentError('PAYMENT_DECLINED', 'conflict', { status: 422 }, 402);
      expect((await retryPendingRefund(deps, pending.refundId)).kind).toBe('still_pending');
      // A definitive refusal (402) fails it and flags the payment.
      gateway.refundError = new PaymentError('PAYMENT_DECLINED', 'no', { status: 402 }, 402);
      expect(await retryPendingRefund(deps, pending.refundId)).toEqual({
        kind: 'rejected',
        automatic: true,
      });
      expect(new Set(gateway.refunds)).toEqual(new Set([`refund:${pending.refundId}`]));
      const payment = await new PaymentTransactionsRepository(getPool().db).findById(paymentId);
      expect(payment?.reviewReason).toBe('automatic_refund_rejected');
      expect((await retryPendingRefund(deps, pending.refundId)).kind).toBe('not_pending');
    });

    it('listFailedOrderPaymentsNeedingReversal pages past rows at the head of the list', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const orderId = await insertOrder({ status: 'canceled' });
        ids.push(await insertPayment(orderId, 'authorized'));
      }
      const repo = new PaymentTransactionsRepository(getPool().db);
      const quietBefore = new Date(Date.now() + 3_600_000);
      const seen: string[] = [];
      let after: FailedOrderReversalCursor | null = null;
      for (;;) {
        const page = await repo.listFailedOrderPaymentsNeedingReversal({
          quietBefore,
          limit: 1,
          after,
        });
        const last = page[page.length - 1];
        if (last === undefined) break;
        seen.push(...page.map((p) => p.paymentId));
        after = last;
      }
      expect(seen.sort()).toEqual([...ids].sort());
    });
  });

  describe('held driver earnings (Payments M9)', () => {
    it('moves the held tip to the delivering driver once', async () => {
      const orderId = await insertOrder({ status: 'delivered', driverId: DRIVER_USER });
      await insertPayment(orderId, 'settled');
      await settle(orderId, null);
      const db = getPool().db;

      expect(await new LedgerEntriesRepository(db).listOrdersWithHeldDriverEarnings(10)).toEqual([
        { orderId },
      ]);
      expect(await assignHeldDriverEarnings(db, orderId)).toBe(800);
      expect(await assignHeldDriverEarnings(db, orderId)).toBe(0);
      const unpaid = await new LedgerEntriesRepository(db).listUnpaidForRecipient(
        'driver',
        DRIVER_USER,
      );
      expect(unpaid.reduce((s, e) => s + e.creditCents - e.debitCents, 0)).toBe(800);
    });

    it('moves earnings credited to a driver who dropped the order onto the delivering driver', async () => {
      const db = getPool().db;
      const droppedDriver = stableUuid('user', 'driver-2');
      // Settled while `droppedDriver` was assigned; DRIVER_USER delivered it.
      const orderId = await insertOrder({ status: 'delivered', driverId: DRIVER_USER });
      await insertPayment(orderId, 'settled');
      await settle(orderId, droppedDriver);

      expect(await new LedgerEntriesRepository(db).listOrdersWithHeldDriverEarnings(10)).toEqual([
        { orderId },
      ]);
      expect(await assignHeldDriverEarnings(db, orderId)).toBe(800);
      expect(await assignHeldDriverEarnings(db, orderId)).toBe(0);
      expect(await new LedgerEntriesRepository(db).listOrdersWithHeldDriverEarnings(10)).toEqual(
        [],
      );
      const ledger = new LedgerEntriesRepository(db);
      const net = (rows: readonly { creditCents: number; debitCents: number }[]): number =>
        rows.reduce((s, e) => s + e.creditCents - e.debitCents, 0);
      expect(net(await ledger.listUnpaidForRecipient('driver', DRIVER_USER))).toBe(800);
      expect(net(await ledger.listUnpaidForRecipient('driver', droppedDriver))).toBe(0);
    });

    it('does not move earnings while the order is still in flight', async () => {
      const db = getPool().db;
      const orderId = await insertOrder({ status: 'en_route_dropoff', driverId: DRIVER_USER });
      await insertPayment(orderId, 'settled');
      await settle(orderId, null);
      expect(await assignHeldDriverEarnings(db, orderId)).toBe(0);
    });
  });

  describe('promo redemption release (L-7)', () => {
    it('deletes the order redemption once and is idempotent', async () => {
      const pool = getPool();
      const orderId = await insertOrder({ status: 'canceled' });
      const [promo] = await pool.sql<{ id: string }[]>`
        INSERT INTO promo_codes (code, type, value, scope, starts_at)
        VALUES (${`REL${String(Math.floor(Math.random() * 1e6))}`}, 'percent', 10, 'platform', now())
        RETURNING id
      `;
      const repo = new PromoRedemptionsRepository(pool.db);
      await repo.create({
        promoId: promo?.id ?? '',
        userId: ALICE,
        orderId,
        amountAppliedCents: 100,
      });

      expect((await repo.releaseForOrder(orderId))?.orderId).toBe(orderId);
      expect(await repo.releaseForOrder(orderId)).toBeNull();
      expect(await repo.countForPromoAndUser(promo?.id ?? '', ALICE)).toBe(0);
    });
  });

  describe('0031 backfill', () => {
    const STP = stableUuid('dispensary', 'stp');

    async function runBackfill(): Promise<void> {
      const sql = await readFile(
        new URL('../../src/migrations/0031_payments_ledger_payouts.sql', import.meta.url),
        'utf8',
      );
      const backfill = sql
        .split('--> statement-breakpoint')
        .filter((stmt) => /^\s*-- \([abcd]\)|INSERT INTO "ledger_entries"/m.test(stmt));
      expect(backfill).toHaveLength(5);
      for (const stmt of backfill) await getPool().sql.unsafe(stmt);
    }

    it('allocates entries paid by legacy windowed payouts, cancels no-bank rows, and debits legacy cashouts', async () => {
      const pool = getPool();
      const ledger = new LedgerEntriesRepository(pool.db);
      const payouts = new PayoutsRepository(pool.db);
      await pool.sql`UPDATE drivers SET aeropay_account_ref = NULL WHERE user_id = ${DRIVER_USER}`;
      // Paid window 2026-05-17 (Central) for the dispensary.
      await ledger.recordTransaction([
        {
          accountType: 'dispensary',
          accountRef: MPLS,
          creditCents: 4_000,
          description: 'in window',
          occurredAt: new Date('2026-05-17T12:00:00Z'),
        },
        {
          accountType: 'dispensary',
          accountRef: MPLS,
          creditCents: 900,
          description: 'late',
          occurredAt: new Date('2026-05-18T12:00:00Z'),
        },
        { accountType: 'platform_revenue', debitCents: 4_900, description: 'offset' },
      ]);
      const paid = await payouts.create({
        recipientType: 'dispensary',
        recipientId: MPLS,
        periodStart: '2026-05-17',
        periodEnd: '2026-05-18',
        grossCents: 4_000,
        netCents: 4_000,
        scheduledFor: '2026-05-18',
        status: 'completed',
      });
      const noBank = await payouts.create({
        recipientType: 'driver',
        recipientId: DRIVER_USER,
        periodStart: '2026-05-17',
        periodEnd: '2026-05-18',
        grossCents: 700,
        netCents: 700,
        scheduledFor: '2026-05-18',
        status: 'pending',
      });
      const cashout = await payouts.create({
        recipientType: 'driver',
        recipientId: DRIVER_USER,
        periodStart: '1970-01-03',
        periodEnd: '1970-01-03',
        grossCents: 1_100,
        netCents: 1_100,
        scheduledFor: '2026-05-18',
        status: 'completed',
      });

      await runBackfill();

      expect(await payouts.listAllocatedEntryIds(paid.id)).toHaveLength(1);
      expect((await payouts.findById(noBank.id))?.status).toBe('canceled');
      const unpaidDisp = await ledger.listUnpaidForRecipient('dispensary', MPLS);
      expect(unpaidDisp.map((e) => e.creditCents)).toEqual([900]);
      const driverLegs = await pool.sql<{ debit: number }[]>`
        SELECT debit_cents AS debit FROM ledger_entries WHERE payout_id = ${cashout.id} AND account_type = 'driver'
      `;
      expect(driverLegs.map((r) => r.debit)).toEqual([1_100]);
    });

    it('keeps a legacy pending row that may have reached Aeropay, pins its bank, and pays its entries only through it', async () => {
      const pool = getPool();
      const ledger = new LedgerEntriesRepository(pool.db);
      const payouts = new PayoutsRepository(pool.db);
      await pool.sql`UPDATE dispensaries SET aeropay_account_ref = 'ba_mpls_legacy' WHERE id = ${MPLS}`;
      await pool.sql`UPDATE dispensaries SET aeropay_account_ref = NULL WHERE id = ${STP}`;
      await ledger.recordTransaction([
        {
          accountType: 'dispensary',
          accountRef: MPLS,
          creditCents: 4_000,
          description: 'window',
          occurredAt: new Date('2026-05-17T12:00:00Z'),
        },
        {
          accountType: 'dispensary',
          accountRef: STP,
          creditCents: 2_500,
          description: 'window',
          occurredAt: new Date('2026-05-17T12:00:00Z'),
        },
        { accountType: 'platform_revenue', debitCents: 6_500, description: 'offset' },
      ]);
      // The old job crashed after inserting this row: it may or may not have
      // reached Aeropay.
      const crashed = await payouts.create({
        recipientType: 'dispensary',
        recipientId: MPLS,
        periodStart: '2026-05-17',
        periodEnd: '2026-05-18',
        grossCents: 4_000,
        netCents: 4_000,
        scheduledFor: '2026-05-18',
        status: 'pending',
      });
      // No bank on file: the old job could never have dispatched it.
      const neverSent = await payouts.create({
        recipientType: 'dispensary',
        recipientId: STP,
        periodStart: '2026-05-17',
        periodEnd: '2026-05-18',
        grossCents: 2_500,
        netCents: 2_500,
        scheduledFor: '2026-05-18',
        status: 'pending',
      });

      await runBackfill();

      const kept = await payouts.findById(crashed.id);
      expect(kept).toMatchObject({ status: 'pending', dispatchBankAccountRef: 'ba_mpls_legacy' });
      expect(await payouts.listAllocatedEntryIds(crashed.id)).toHaveLength(1);
      // The nightly job finds nothing to pay MPLS a second time...
      expect(await ledger.listUnpaidForRecipient('dispensary', MPLS)).toEqual([]);
      const claim = await claimUnpaidEntriesForPayout(pool.db, {
        recipientType: 'dispensary',
        recipientId: MPLS,
        now: NOW,
      });
      expect(claim.kind).toBe('nothing');
      // ...and the stale-pending sweep still sees the legacy row.
      const stale = await payouts.listStalePending(new Date(Date.now() + 60_000));
      expect(stale.map((p) => p.id)).toContain(crashed.id);

      // The no-bank row is canceled and its entries stay unpaid for the next run.
      expect((await payouts.findById(neverSent.id))?.status).toBe('canceled');
      expect(
        (await ledger.listUnpaidForRecipient('dispensary', STP)).map((e) => e.creditCents),
      ).toEqual([2_500]);
    });
  });

  describe('PayoutsRepository dispatch helpers (M-26, Workers L1)', () => {
    it('pins the first dispatch bank account and keeps it on retry', async () => {
      const payouts = new PayoutsRepository(getPool().db);
      const row = await payouts.create({
        recipientType: 'dispensary',
        recipientId: MPLS,
        periodStart: '2026-05-17',
        periodEnd: '2026-05-18',
        grossCents: 100,
        netCents: 100,
        scheduledFor: '2026-05-18',
      });
      expect(
        (await payouts.pinDispatchBankAccount(row.id, 'ba_first'))?.dispatchBankAccountRef,
      ).toBe('ba_first');
      expect(
        (await payouts.pinDispatchBankAccount(row.id, 'ba_relinked'))?.dispatchBankAccountRef,
      ).toBe('ba_first');
      await payouts.transitionStatus(row.id, ['pending'], 'processing');
      expect(await payouts.pinDispatchBankAccount(row.id, 'ba_other')).toBeNull();
    });

    it('listStalePending pages with a keyset cursor', async () => {
      const payouts = new PayoutsRepository(getPool().db);
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const row = await payouts.create({
          recipientType: 'dispensary',
          recipientId: MPLS,
          periodStart: '2026-05-17',
          periodEnd: '2026-05-18',
          grossCents: 100,
          netCents: 100,
          scheduledFor: '2026-05-18',
        });
        ids.push(row.id);
      }
      const cutoff = new Date(Date.now() + 60_000);
      const seen: string[] = [];
      let after: { readonly createdAt: Date; readonly id: string } | null = null;
      for (;;) {
        const page = await payouts.listStalePending(cutoff, 2, after);
        const last = page[page.length - 1];
        if (last === undefined) break;
        seen.push(...page.map((p) => p.id));
        after = last;
      }
      expect(seen.sort()).toEqual([...ids].sort());
    });
  });
});
