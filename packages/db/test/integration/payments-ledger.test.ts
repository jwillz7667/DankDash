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
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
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
  reverseFailedOrderPayment,
  stableUuid,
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
  failCancel = false;
  refundPayment = (input: {
    readonly idempotencyKey: string;
  }): Promise<{ readonly id: string }> => {
    this.refunds.push(input.idempotencyKey);
    if (this.failRefund) return Promise.reject(new Error('aeropay 503'));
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
    await getPool().sql.unsafe(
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

    it('finalizeRefund marks the refund failed on a provider error and never writes legs', async () => {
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

      await expect(finalizeRefund({ db: getPool().db, gateway }, refund.id)).rejects.toMatchObject({
        code: 'PAYMENT_PROVIDER_UNAVAILABLE',
      });
      expect((await refunds.findById(refund.id))?.status).toBe('failed');
      expect(await netFor(orderId, 'refund_reserve')).toBe(0);
      // A failed refund is not pending any more: a second finalize is a no-op.
      expect((await finalizeRefund({ db: getPool().db, gateway }, refund.id)).kind).toBe(
        'not_pending',
      );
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
    it('allocates entries paid by legacy windowed payouts, cancels no-bank rows, and debits legacy cashouts', async () => {
      const pool = getPool();
      const ledger = new LedgerEntriesRepository(pool.db);
      const payouts = new PayoutsRepository(pool.db);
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

      const sql = await readFile(
        new URL('../../src/migrations/0031_payments_ledger_payouts.sql', import.meta.url),
        'utf8',
      );
      const backfill = sql
        .split('--> statement-breakpoint')
        .filter((stmt) => /^\s*-- \([abc]\)|INSERT INTO "ledger_entries"/m.test(stmt));
      for (const stmt of backfill) await pool.sql.unsafe(stmt);

      expect(await payouts.listAllocatedEntryIds(paid.id)).toHaveLength(1);
      expect((await payouts.findById(noBank.id))?.status).toBe('canceled');
      const unpaidDisp = await ledger.listUnpaidForRecipient('dispensary', MPLS);
      expect(unpaidDisp.map((e) => e.creditCents)).toEqual([900]);
      const driverLegs = await pool.sql<{ debit: number }[]>`
        SELECT debit_cents AS debit FROM ledger_entries WHERE payout_id = ${cashout.id} AND account_type = 'driver'
      `;
      expect(driverLegs.map((r) => r.debit)).toEqual([1_100]);
    });
  });
});
