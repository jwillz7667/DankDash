/**
 * Repository-level coverage for the checkout hardening in migration 0036
 * (2026-12-02 audit, work package "checkout"):
 *
 *   - M-12  cart TTL is real: expired carts are invisible to the live lookup,
 *           never reused by get-or-create, never resurrected by touch /
 *           setPromoCode, and reaped by deleteExpired.
 *   - L-11  merged cart quantity is clamped in SQL and the per-line CHECK
 *           rejects anything above 9,999.
 *   - L-13  the short-code probe matches the global UNIQUE constraint, and a
 *           concurrent insert of the same code is absorbed by a savepoint
 *           retry instead of aborting the caller's transaction.
 *   - M-4   the checkout idempotency key is unique per customer; the payment
 *           row completion is first-wins; promo redemptions can be released.
 *   - L-17  the PostGIS delivery-polygon probe.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CartItemsRepository,
  CartsRepository,
  DispensariesRepository,
  DispensaryListingsRepository,
  CHECKOUT_IDEMPOTENCY_KEY_CONSTRAINT,
  CHECKOUT_OUTCOME_UNKNOWN_CODE,
  CHECKOUT_PENDING_PROVIDER_REF_PREFIX,
  OrderInventoryRestorationsRepository,
  OrdersRepository,
  PaymentTransactionsRepository,
  PromoRedemptionsRepository,
  UserAddressesRepository,
  isUniqueViolation,
  newId,
  stableUuid,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const ALICE = stableUuid('user', 'customer-1');
const BEN = stableUuid('user', 'customer-2');
const MPLS = stableUuid('dispensary', 'mpls');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');

const HOUR_MS = 60 * 60 * 1000;

async function expireCart(cartId: string): Promise<void> {
  await getPool().sql`
    UPDATE carts SET expires_at = NOW() - interval '1 minute' WHERE id = ${cartId}
  `;
}

async function firstMplsListing(): Promise<{ id: string; priceCents: number }> {
  const listings = await new DispensaryListingsRepository(getPool().db).listForDispensary(MPLS);
  const listing = listings[0];
  if (listing === undefined) throw new TypeError('seed has no MPLS listings');
  return { id: listing.id, priceCents: listing.priceCents };
}

function orderInput(): {
  readonly userId: string;
  readonly dispensaryId: string;
  readonly deliveryAddressId: string;
  readonly status: 'placed';
  readonly subtotalCents: number;
  readonly cannabisTaxCents: number;
  readonly salesTaxCents: number;
  readonly deliveryFeeCents: number;
  readonly totalCents: number;
  readonly complianceCheckPayload: Record<string, unknown>;
  readonly deliveryAddressSnapshot: Record<string, unknown>;
} {
  return {
    userId: ALICE,
    dispensaryId: MPLS,
    deliveryAddressId: ADDR_ALICE,
    status: 'placed',
    subtotalCents: 1000,
    cannabisTaxCents: 100,
    salesTaxCents: 100,
    deliveryFeeCents: 0,
    totalCents: 1200,
    complianceCheckPayload: {},
    deliveryAddressSnapshot: {},
  };
}

describe('checkout hardening (migration 0036)', () => {
  beforeEach(async () => {
    await seedDefault();
  }, 60_000);

  describe('cart TTL (M-12)', () => {
    it('hides an expired cart from the live lookup and replaces it on get-or-create', async () => {
      const pool = getPool();
      const carts = new CartsRepository(pool.db);
      const items = new CartItemsRepository(pool.db);
      const listing = await firstMplsListing();

      const stale = await carts.createOrGetActive(ALICE, MPLS);
      await items.addOrIncrement({
        cartId: stale.id,
        listingId: listing.id,
        quantity: 2,
        unitPriceCents: listing.priceCents,
      });
      await expireCart(stale.id);

      expect(await carts.findActiveForUserAndDispensary(ALICE, MPLS)).toBeNull();

      const fresh = await carts.createOrGetActive(ALICE, MPLS);
      expect(fresh.id).not.toBe(stale.id);
      expect(fresh.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3 * HOUR_MS);
      // The stale lines (and their stale prices) did not carry over.
      expect(await items.listForCart(fresh.id)).toEqual([]);
      expect(await carts.findById(stale.id)).toBeNull();
    });

    it('does not resurrect an expired cart via touch or setPromoCode', async () => {
      const carts = new CartsRepository(getPool().db);
      const cart = await carts.createOrGetActive(BEN, MPLS);
      await expireCart(cart.id);

      expect(await carts.touch(cart.id)).toBeNull();
      expect(await carts.setPromoCode(cart.id, null)).toBeNull();
      const row = await carts.findById(cart.id);
      expect(row?.expiresAt.getTime()).toBeLessThan(Date.now());
    });

    it('touch extends a live cart', async () => {
      const carts = new CartsRepository(getPool().db);
      const cart = await carts.createOrGetActive(BEN, MPLS);
      const touched = await carts.touch(cart.id);
      expect(touched?.id).toBe(cart.id);
      expect(touched?.expiresAt.getTime()).toBeGreaterThanOrEqual(cart.expiresAt.getTime());
    });

    it('deleteExpired reaps only expired carts and cascades their items', async () => {
      const pool = getPool();
      const carts = new CartsRepository(pool.db);
      const items = new CartItemsRepository(pool.db);
      const listing = await firstMplsListing();

      const expired = await carts.createOrGetActive(ALICE, MPLS);
      await items.addOrIncrement({
        cartId: expired.id,
        listingId: listing.id,
        quantity: 1,
        unitPriceCents: listing.priceCents,
      });
      const live = await carts.createOrGetActive(BEN, MPLS);
      await expireCart(expired.id);

      const deleted = await carts.deleteExpired(new Date());
      expect(deleted).toBe(1);
      expect(await carts.findById(expired.id)).toBeNull();
      expect(await carts.findById(live.id)).not.toBeNull();
      const [orphans] = await pool.sql<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM cart_items WHERE cart_id = ${expired.id}
      `;
      expect(orphans?.n).toBe(0);
    });
  });

  describe('cart line quantity cap (L-11)', () => {
    it('clamps the merged quantity at 9999 instead of overflowing', async () => {
      const pool = getPool();
      const carts = new CartsRepository(pool.db);
      const items = new CartItemsRepository(pool.db);
      const listing = await firstMplsListing();
      const cart = await carts.createOrGetActive(ALICE, MPLS);

      await items.addOrIncrement({
        cartId: cart.id,
        listingId: listing.id,
        quantity: 9_000,
        unitPriceCents: listing.priceCents,
      });
      const merged = await items.addOrIncrement({
        cartId: cart.id,
        listingId: listing.id,
        quantity: 9_000,
        unitPriceCents: listing.priceCents,
      });
      expect(merged.quantity).toBe(9_999);
    });

    it('rejects a line above the cap at the database tier', async () => {
      const pool = getPool();
      const carts = new CartsRepository(pool.db);
      const items = new CartItemsRepository(pool.db);
      const listing = await firstMplsListing();
      const cart = await carts.createOrGetActive(ALICE, MPLS);
      const item = await items.addOrIncrement({
        cartId: cart.id,
        listingId: listing.id,
        quantity: 1,
        unitPriceCents: listing.priceCents,
      });

      await expect(
        pool.sql`UPDATE cart_items SET quantity = 10000 WHERE id = ${item.id}`,
      ).rejects.toMatchObject({ code: '23514', constraint_name: 'cart_items_qty_max' });
    });
  });

  describe('order short codes (L-13)', () => {
    it('treats a code used by an old order as taken (global, like the UNIQUE constraint)', async () => {
      const pool = getPool();
      const orders = new OrdersRepository(pool.db);
      const old = await orders.createWithUniqueShortCode(orderInput(), () => 'OLD001');
      await pool.sql`
        UPDATE orders SET placed_at = NOW() - interval '400 days' WHERE id = ${old.id}
      `;
      expect(await orders.shortCodeExists('OLD001')).toBe(true);
      expect(await orders.shortCodeExists('NEW001')).toBe(false);

      const codes = ['OLD001', 'NEW001'];
      const created = await orders.createWithUniqueShortCode(orderInput(), () => {
        const next = codes.shift();
        if (next === undefined) throw new TypeError('generator exhausted');
        return next;
      });
      expect(created.shortCode).toBe('NEW001');
    });

    it('absorbs a concurrent insert of the same code with a savepoint retry', async () => {
      const pool = getPool();
      const reserved = pool.sql.reserve();
      const blocker = await reserved;
      try {
        await blocker`BEGIN`;
        await blocker`
          INSERT INTO orders (
            short_code, user_id, dispensary_id, delivery_address_id, status,
            subtotal_cents, cannabis_tax_cents, sales_tax_cents, delivery_fee_cents,
            total_cents, compliance_check_payload, delivery_address_snapshot
          ) VALUES (
            'RACE01', ${ALICE}, ${MPLS}, ${ADDR_ALICE}, 'placed',
            1000, 100, 100, 0, 1200, '{}'::jsonb, '{}'::jsonb
          )
        `;

        const codes = ['RACE01', 'RACE02'];
        const inserting = pool.db.transaction(async (tx) => {
          const orders = new OrdersRepository(tx);
          const order = await orders.createWithUniqueShortCode(orderInput(), () => {
            const next = codes.shift();
            if (next === undefined) throw new TypeError('generator exhausted');
            return next;
          });
          // The outer transaction must still be usable after the retry.
          const again = await orders.findById(order.id);
          return again?.shortCode ?? null;
        });
        // Give the INSERT time to block on the uncommitted RACE01 row.
        await new Promise((resolve) => setTimeout(resolve, 200));
        await blocker`COMMIT`;
        expect(await inserting).toBe('RACE02');
      } finally {
        blocker.release();
      }
    });

    it('fails loudly once the attempts budget is exhausted', async () => {
      const orders = new OrdersRepository(getPool().db);
      await orders.createWithUniqueShortCode(orderInput(), () => 'DUP001');
      await expect(
        orders.createWithUniqueShortCode(orderInput(), () => 'DUP001', 3),
      ).rejects.toThrow(/no unique short code after 3 attempts/);
    });
  });

  describe('checkout idempotency + payment completion (M-4)', () => {
    it('keys the idempotency lookup per customer and enforces uniqueness', async () => {
      const pool = getPool();
      const orders = new OrdersRepository(pool.db);
      const created = await orders.createWithUniqueShortCode(orderInput(), () => 'IDEM01');
      const cartId = stableUuid('cart', 'idem-cart');
      await orders.recordCheckoutIdempotencyKey(ALICE, 'key-1', created.id, cartId);
      const match = await orders.findByCheckoutIdempotencyKey(ALICE, 'key-1');
      expect(match?.order.id).toBe(created.id);
      expect(match?.cartId).toBe(cartId);
      expect(await orders.findByCheckoutIdempotencyKey(BEN, 'key-1')).toBeNull();
      expect(await orders.findByCheckoutIdempotencyKey(ALICE, 'key-2')).toBeNull();

      const other = await orders.createWithUniqueShortCode(orderInput(), () => 'IDEM02');
      let caught: unknown;
      try {
        await orders.recordCheckoutIdempotencyKey(ALICE, 'key-1', other.id, cartId);
      } catch (err) {
        caught = err;
      }
      expect(isUniqueViolation(caught, CHECKOUT_IDEMPOTENCY_KEY_CONSTRAINT)).toBe(true);
      expect(isUniqueViolation(caught, 'some_other_constraint')).toBe(false);
      expect(isUniqueViolation(new TypeError('not a pg error'))).toBe(false);
    });

    it('completeInitiated is first-wins', async () => {
      const pool = getPool();
      const orders = new OrdersRepository(pool.db);
      const payments = new PaymentTransactionsRepository(pool.db);
      const order = await orders.createWithUniqueShortCode(orderInput(), () => 'PAY001');
      const id = newId();
      await payments.create({
        id,
        orderId: order.id,
        paymentMethodId: null,
        provider: 'aeropay',
        providerRef: `pending:${id}`,
        amountCents: 1200,
        status: 'initiated',
        initiatedAt: new Date(),
        rawResponse: {},
      });

      const first = await payments.completeInitiated(id, {
        status: 'authorized',
        providerRef: 'pay_1',
        authorizedAt: new Date(),
      });
      expect(first?.status).toBe('authorized');
      expect(first?.providerRef).toBe('pay_1');

      const second = await payments.completeInitiated(id, { status: 'failed' });
      expect(second).toBeNull();
      expect((await payments.findById(id))?.status).toBe('authorized');
    });

    it('finds an outcome-unknown checkout charge by order and adopts the real provider ref once', async () => {
      const pool = getPool();
      const orders = new OrdersRepository(pool.db);
      const payments = new PaymentTransactionsRepository(pool.db);
      const order = await orders.createWithUniqueShortCode(orderInput(), () => 'UNKN01');
      const id = newId();
      const pendingRef = `${CHECKOUT_PENDING_PROVIDER_REF_PREFIX}${id}`;
      await payments.create({
        id,
        orderId: order.id,
        paymentMethodId: null,
        provider: 'aeropay',
        providerRef: pendingRef,
        amountCents: 1200,
        status: 'initiated',
        initiatedAt: new Date(),
        rawResponse: {},
      });
      // Still initiated: not an unknown-outcome failure yet.
      expect(await payments.findOutcomeUnknownCheckoutCharge(order.id)).toBeNull();

      await payments.completeInitiated(id, {
        status: 'failed',
        failedAt: new Date(),
        failureCode: CHECKOUT_OUTCOME_UNKNOWN_CODE,
      });
      expect((await payments.findOutcomeUnknownCheckoutCharge(order.id))?.id).toBe(id);

      const adopted = await payments.adoptProviderRef(id, pendingRef, 'pay_late_1');
      expect(adopted?.providerRef).toBe('pay_late_1');
      // A second delivery racing on the old ref writes nothing.
      expect(await payments.adoptProviderRef(id, pendingRef, 'pay_late_1')).toBeNull();
      // Once adopted it is found by provider ref, no longer by the fallback.
      expect(await payments.findOutcomeUnknownCheckoutCharge(order.id)).toBeNull();
      expect((await payments.findByProviderRef('aeropay', 'pay_late_1'))?.id).toBe(id);
    });

    it('closes only an outcome-unknown failed charge, once, past the forward-only rule', async () => {
      const pool = getPool();
      const orders = new OrdersRepository(pool.db);
      const payments = new PaymentTransactionsRepository(pool.db);
      const order = await orders.createWithUniqueShortCode(orderInput(), () => 'UNKN02');
      const base = {
        orderId: order.id,
        paymentMethodId: null,
        provider: 'aeropay' as const,
        amountCents: 1200,
        status: 'initiated' as const,
        initiatedAt: new Date(),
        rawResponse: {},
      };
      const unknownId = newId();
      await payments.create({ ...base, id: unknownId, providerRef: 'pay_unknown_1' });
      await payments.completeInitiated(unknownId, {
        status: 'failed',
        failedAt: new Date(),
        failureCode: CHECKOUT_OUTCOME_UNKNOWN_CODE,
      });
      const declinedId = newId();
      await payments.create({ ...base, id: declinedId, providerRef: 'pay_declined_1' });
      await payments.completeInitiated(declinedId, {
        status: 'failed',
        failedAt: new Date(),
        failureCode: 'INSUFFICIENT_FUNDS',
      });

      // The general forward-only write still refuses failed -> refunded.
      expect(await payments.updateStatus(unknownId, 'refunded')).toBeNull();
      // An ordinary decline cannot be closed through the reversal exit.
      expect(await payments.closeOutcomeUnknownCheckoutCharge(declinedId, 'canceled')).toBeNull();

      const closed = await payments.closeOutcomeUnknownCheckoutCharge(unknownId, 'refunded');
      expect(closed?.status).toBe('refunded');
      // A replayed reversal matches nothing.
      expect(await payments.closeOutcomeUnknownCheckoutCharge(unknownId, 'canceled')).toBeNull();
    });

    it('restores a failed checkout order stock exactly once through the shared ledger', async () => {
      const pool = getPool();
      const orders = new OrdersRepository(pool.db);
      const listing = await firstMplsListing();
      const order = await orders.createWithUniqueShortCode(orderInput(), () => 'RSTK01');
      await pool.sql`
        INSERT INTO order_items (id, order_id, listing_id, product_snapshot, quantity,
          unit_price_cents, line_subtotal_cents, thc_mg_total, cannabis_tax_cents, sales_tax_cents)
        VALUES (${newId()}, ${order.id}, ${listing.id}, '{}'::jsonb, 3,
          ${listing.priceCents}, ${listing.priceCents * 3}, '0', 0, 0)
      `;
      await pool.sql`
        INSERT INTO order_events (id, order_id, event_type, occurred_at)
        VALUES (${newId()}, ${order.id}, 'order_placed', NOW())
      `;
      const qty = async (): Promise<number> => {
        const [row] = await pool.sql<{ q: number }[]>`
          SELECT quantity_available AS q FROM dispensary_listings WHERE id = ${listing.id}
        `;
        return row?.q ?? Number.NaN;
      };
      const before = await qty();

      const restorations = new OrderInventoryRestorationsRepository(pool.db);
      expect(await restorations.restoreForOrder(order.id, 'payment_failed')).toBe(true);
      expect(await qty()).toBe(before + 3);
      expect(await restorations.restoreForOrder(order.id, 'payment_failed')).toBe(false);
      expect(await qty()).toBe(before + 3);
    });

    it('releases a promo redemption for an order', async () => {
      const pool = getPool();
      const orders = new OrdersRepository(pool.db);
      const order = await orders.createWithUniqueShortCode(orderInput(), () => 'PROMO1');
      const [promo] = await pool.sql<{ id: string }[]>`
        INSERT INTO promo_codes (code, type, value, scope, starts_at)
        VALUES ('RELEASE10', 'percent', 10, 'platform', NOW() - interval '1 day')
        RETURNING id
      `;
      if (promo === undefined) throw new TypeError('promo insert returned no row');
      const redemptions = new PromoRedemptionsRepository(pool.db);
      await redemptions.create({
        promoId: promo.id,
        userId: ALICE,
        orderId: order.id,
        amountAppliedCents: 100,
      });
      expect(await redemptions.countForPromoAndUser(promo.id, ALICE)).toBe(1);
      expect(await redemptions.deleteForOrder(order.id)).toBe(1);
      expect(await redemptions.countForPromoAndUser(promo.id, ALICE)).toBe(0);
      expect(await redemptions.deleteForOrder(order.id)).toBe(0);
    });
  });

  describe('address validation flag (H-2)', () => {
    it('clears is_validated on an unverified location edit and stamps it on a verified one', async () => {
      const addresses = new UserAddressesRepository(getPool().db);
      const seeded = await addresses.findById(ADDR_ALICE);
      expect(seeded?.isValidated).toBe(true);

      const labelOnly = await addresses.update(ADDR_ALICE, { label: 'Casa' });
      expect(labelOnly?.isValidated).toBe(true);

      const moved = await addresses.update(ADDR_ALICE, { line1: '1 Somewhere Else' });
      expect(moved?.isValidated).toBe(false);
      expect(moved?.validatedAt).toBeNull();

      if (moved === null) throw new TypeError('address vanished');
      const validatedAt = new Date('2026-12-02T12:00:00.000Z');
      const verified = await addresses.update(
        ADDR_ALICE,
        { location: { type: 'Point', coordinates: [-93.27, 44.97] } },
        { validatedAt, ifUnchanged: moved },
      );
      expect(verified?.isValidated).toBe(true);
      expect(verified?.validatedAt?.toISOString()).toBe(validatedAt.toISOString());
    });

    it('refuses a verified update once a concurrent edit changed a geocoded field', async () => {
      const addresses = new UserAddressesRepository(getPool().db);
      const before = await addresses.findById(ADDR_ALICE);
      if (before === null) throw new TypeError('seeded address missing');

      // Request A geocoded "<before> with a new city"; meanwhile request B
      // changed the street. A's stamp must not land on B's street.
      await addresses.update(ADDR_ALICE, { line1: '9 Concurrent Ave' });
      const stale = await addresses.update(
        ADDR_ALICE,
        { city: 'Saint Paul', location: { type: 'Point', coordinates: [-93.09, 44.95] } },
        { validatedAt: new Date(), ifUnchanged: before },
      );
      expect(stale).toBeNull();

      const after = await addresses.findById(ADDR_ALICE);
      expect(after?.line1).toBe('9 Concurrent Ave');
      expect(after?.city).toBe(before.city);
      expect(after?.isValidated).toBe(false);
    });
  });

  describe('PostGIS delivery geofence (L-17)', () => {
    it('answers ST_Contains for the dispensary polygon', async () => {
      const dispensaries = new DispensariesRepository(getPool().db);
      // Alice's seeded downtown Minneapolis address is inside MPLS's polygon.
      expect(
        await dispensaries.deliveryPolygonContains(MPLS, {
          type: 'Point',
          coordinates: [-93.276, 44.974],
        }),
      ).toBe(true);
      // Hudson, WI.
      expect(
        await dispensaries.deliveryPolygonContains(MPLS, {
          type: 'Point',
          coordinates: [-92.7568, 44.9747],
        }),
      ).toBe(false);
      expect(
        await dispensaries.deliveryPolygonContains(stableUuid('dispensary', 'missing'), {
          type: 'Point',
          coordinates: [-93.276, 44.974],
        }),
      ).toBe(false);
    });
  });
});
