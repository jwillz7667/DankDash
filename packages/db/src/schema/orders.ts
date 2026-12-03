import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  primaryKey,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { dispensaryListings } from './catalog.js';
import { dispensaries } from './dispensaries.js';
import { discountFundedBy, orderStatus } from './enums.js';
import { userAddresses, users } from './identity.js';
import { promoCodes } from './promotions.js';

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    shortCode: text('short_code').notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    dispensaryId: uuid('dispensary_id')
      .notNull()
      .references(() => dispensaries.id, { onDelete: 'restrict' }),
    driverId: uuid('driver_id').references(() => users.id, { onDelete: 'restrict' }),
    deliveryAddressId: uuid('delivery_address_id')
      .notNull()
      .references(() => userAddresses.id, { onDelete: 'restrict' }),

    status: orderStatus('status').notNull().default('placed'),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),

    subtotalCents: integer('subtotal_cents').notNull(),
    cannabisTaxCents: integer('cannabis_tax_cents').notNull(),
    salesTaxCents: integer('sales_tax_cents').notNull(),
    deliveryFeeCents: integer('delivery_fee_cents').notNull(),
    driverTipCents: integer('driver_tip_cents').notNull().default(0),
    discountCents: integer('discount_cents').notNull().default(0),
    // Promo snapshot. `promoCodeId` is the applied code (null = none);
    // `discountFundedBy` is who eats the discount at settlement. Both are set
    // or both null (enforced by CHECK) — the settlement path reads
    // `discountFundedBy` to route the discount cost without joining back to
    // the promo. `SET NULL` on promo delete keeps historical orders intact.
    promoCodeId: uuid('promo_code_id').references(() => promoCodes.id, { onDelete: 'set null' }),
    discountFundedBy: discountFundedBy('discount_funded_by'),
    totalCents: integer('total_cents').notNull(),

    complianceCheckPayload: jsonb('compliance_check_payload').notNull(),
    deliveryAddressSnapshot: jsonb('delivery_address_snapshot').notNull(),

    // Future-dated ("schedule for later") delivery target. NULL = ASAP
    // fulfillment, the default. When set, checkout has already validated
    // that this instant falls inside the dispensary's open hours AND the MN
    // legal sale window (Minn. Stat. § 342.27) at the scheduled time, and
    // snapshotted that compliance evaluation onto `compliance_check_payload`.
    // The order still flows through the normal state machine; only the
    // auto-dispatch hop (ready_for_pickup → awaiting_driver) is deferred
    // until `scheduled_for - SCHEDULED_DISPATCH_LEAD` — see the scheduled-
    // release worker and OrderDispatchQueueListener.
    scheduledFor: timestamp('scheduled_for', { withTimezone: true, mode: 'date' }),

    placedAt: timestamp('placed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    paymentFailedAt: timestamp('payment_failed_at', { withTimezone: true, mode: 'date' }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'date' }),
    rejectedAt: timestamp('rejected_at', { withTimezone: true, mode: 'date' }),
    preppingAt: timestamp('prepping_at', { withTimezone: true, mode: 'date' }),
    preparedAt: timestamp('prepared_at', { withTimezone: true, mode: 'date' }),
    awaitingDriverAt: timestamp('awaiting_driver_at', { withTimezone: true, mode: 'date' }),
    dispatchFailedAt: timestamp('dispatch_failed_at', { withTimezone: true, mode: 'date' }),
    driverAssignedAt: timestamp('driver_assigned_at', { withTimezone: true, mode: 'date' }),
    enRoutePickupAt: timestamp('en_route_pickup_at', { withTimezone: true, mode: 'date' }),
    pickedUpAt: timestamp('picked_up_at', { withTimezone: true, mode: 'date' }),
    enRouteDropoffAt: timestamp('en_route_dropoff_at', { withTimezone: true, mode: 'date' }),
    arrivedAtDropoffAt: timestamp('arrived_at_dropoff_at', { withTimezone: true, mode: 'date' }),
    idScanPendingAt: timestamp('id_scan_pending_at', { withTimezone: true, mode: 'date' }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true, mode: 'date' }),
    returnedToStoreAt: timestamp('returned_to_store_at', { withTimezone: true, mode: 'date' }),
    canceledAt: timestamp('canceled_at', { withTimezone: true, mode: 'date' }),
    canceledBy: uuid('canceled_by').references(() => users.id),
    cancelReason: text('cancel_reason'),
    disputedAt: timestamp('disputed_at', { withTimezone: true, mode: 'date' }),

    deliveryIdScanRef: text('delivery_id_scan_ref'),
    deliveryIdScanPassed: boolean('delivery_id_scan_passed'),
    deliveryIdScanAt: timestamp('delivery_id_scan_at', { withTimezone: true, mode: 'date' }),

    customerRating: smallint('customer_rating'),
    customerReview: text('customer_review'),
    dispensaryRating: smallint('dispensary_rating'),
    driverRating: smallint('driver_rating'),
    ratedAt: timestamp('rated_at', { withTimezone: true, mode: 'date' }),

    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'orders_total_matches',
      sql`${table.totalCents} = ${table.subtotalCents} + ${table.cannabisTaxCents} + ${table.salesTaxCents}
            + ${table.deliveryFeeCents} + ${table.driverTipCents} - ${table.discountCents}`,
    ),
    // A promo is either fully attached (code + funder) or fully absent. The
    // funder drives the settlement split, so it must never be present without
    // a code or vice-versa. Discount amount is intentionally NOT tied to this:
    // a valid promo (e.g. free_delivery with no delivery fee) can yield a 0
    // discount while still being an attached, funded redemption.
    check(
      'orders_promo_funding_consistency',
      sql`(${table.promoCodeId} IS NULL) = (${table.discountFundedBy} IS NULL)`,
    ),
    check(
      'orders_rating_range',
      sql`(${table.customerRating} IS NULL OR ${table.customerRating} BETWEEN 1 AND 5)
            AND (${table.dispensaryRating} IS NULL OR ${table.dispensaryRating} BETWEEN 1 AND 5)
            AND (${table.driverRating} IS NULL OR ${table.driverRating} BETWEEN 1 AND 5)`,
    ),
    index('orders_user_placed_idx').on(table.userId, table.placedAt),
    index('orders_dispensary_status_idx').on(table.dispensaryId, table.status, table.placedAt),
    index('orders_driver_idx')
      .on(table.driverId)
      .where(sql`${table.driverId} IS NOT NULL`),
    index('orders_status_idx').on(table.status, table.placedAt),
    // Scheduled-release worker scans orders parked in `ready_for_pickup`
    // whose `scheduled_for` is due. Partial on the exact predicate keeps
    // the index to only the (small) set of future-dated, prepared orders.
    index('orders_scheduled_release_idx')
      .on(table.scheduledFor)
      .where(sql`${table.scheduledFor} IS NOT NULL AND ${table.status} = 'ready_for_pickup'`),
    // ASAP sweep (scheduled-release tick): ASAP orders stuck in
    // `ready_for_pickup` past the grace period because the post-commit
    // auto-dispatch listener never ran. `status_changed_at` is the instant
    // the order entered `ready_for_pickup`.
    index('orders_asap_ready_idx')
      .on(table.statusChangedAt)
      .where(sql`${table.scheduledFor} IS NULL AND ${table.status} = 'ready_for_pickup'`),
    index('orders_active_idx')
      .on(table.placedAt)
      .where(sql`${table.status} NOT IN ('delivered','canceled','rejected')`),
    // Veriff webhook receiver looks up the order by verification id (which
    // we stash in delivery_id_scan_ref when the scan session is created).
    // Partial WHERE NOT NULL keeps the index small — only orders that have
    // been (or are being) handed off carry a value.
    index('orders_delivery_id_scan_ref_idx')
      .on(table.deliveryIdScanRef)
      .where(sql`${table.deliveryIdScanRef} IS NOT NULL`),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    listingId: uuid('listing_id')
      .notNull()
      .references(() => dispensaryListings.id, { onDelete: 'restrict' }),
    productSnapshot: jsonb('product_snapshot').notNull(),
    metrcPackageTag: text('metrc_package_tag'),
    quantity: integer('quantity').notNull(),
    unitPriceCents: integer('unit_price_cents').notNull(),
    lineSubtotalCents: integer('line_subtotal_cents').notNull(),
    thcMgTotal: numeric('thc_mg_total', { precision: 12, scale: 3 }).notNull(),
    cbdMgTotal: numeric('cbd_mg_total', { precision: 12, scale: 3 }).notNull().default('0'),
    weightGramsTotal: numeric('weight_grams_total', { precision: 12, scale: 3 })
      .notNull()
      .default('0'),
    cannabisTaxCents: integer('cannabis_tax_cents').notNull(),
    salesTaxCents: integer('sales_tax_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    check('order_items_qty_positive', sql`${table.quantity} > 0`),
    index('order_items_order_idx').on(table.orderId),
    index('order_items_listing_idx').on(table.listingId),
    // Migration 0027 (audit H-1): backs the snapshot arm of
    // dankdash_product_has_sales, which still finds a shared product's sales
    // after the copy-on-write fork repoints its listings onto the fork.
    index('order_items_snapshot_product_id_idx').on(
      sql`(${table.productSnapshot} ->> 'productId')`,
    ),
  ],
);

/**
 * Append-only event log. Partitioned by month on `occurred_at`; the
 * primary key is `(id, occurred_at)` because every Postgres partitioned
 * table's PK must include the partition key.
 *
 * Drizzle does not natively emit `PARTITION BY` clauses today, so the
 * table is **defined in raw migration SQL** rather than via `pgTable`.
 * This export carries the column shape for the repository layer.
 */
export const orderEvents = pgTable(
  'order_events',
  {
    id: uuid('id').notNull().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    eventType: text('event_type').notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id),
    actorRole: text('actor_role'),
    payload: jsonb('payload')
      .notNull()
      .default(sql`'{}'::jsonb`),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  () => [
    // PK and partition declared in raw migration SQL. Index for repo lookups.
  ],
);

/**
 * Append-only audit row for every order-state transition. Sibling to
 * `order_events`: that table is the free-text event stream; this one
 * pins from/to status as typed columns, partitioned monthly on
 * `changed_at`. Both are written by the OrderTransitionService inside
 * the same DB transaction that flips `orders.status`.
 *
 * Like `order_events`, the table is partitioned in raw migration SQL
 * (Drizzle does not emit PARTITION BY today), so this declaration carries
 * the column shape for the repository layer only.
 */
export const orderStatusHistory = pgTable(
  'order_status_history',
  {
    id: uuid('id').notNull().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    fromStatus: orderStatus('from_status').notNull(),
    toStatus: orderStatus('to_status').notNull(),
    eventType: text('event_type').notNull(),
    changedBy: uuid('changed_by').references(() => users.id),
    actorRole: text('actor_role'),
    reason: text('reason'),
    changedAt: timestamp('changed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  () => [
    // PK + partition declared in raw migration SQL.
  ],
);

/**
 * Transactional outbox for `OrderTransitionedEvent` (migration 0029).
 * `OrdersRepository.applyTransition` inserts one row per transition inside
 * the transition tx; `id` is the `order_events.id` of that transition (the
 * event's `eventId`). The API stamps `dispatched_at` after emitting; the
 * API drain loop emits rows still undispatched once `next_attempt_at`
 * passes. Not partitioned, not append-only: delivery bookkeeping, not audit.
 */
export const orderTransitionOutbox = pgTable(
  'order_transition_outbox',
  {
    id: uuid('id').primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    fromStatus: orderStatus('from_status').notNull(),
    toStatus: orderStatus('to_status').notNull(),
    actorUserId: uuid('actor_user_id'),
    actorRole: text('actor_role'),
    actorDispensaryId: uuid('actor_dispensary_id'),
    reason: text('reason'),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('order_transition_outbox_attempts_nonneg', sql`${table.attempts} >= 0`),
    index('order_transition_outbox_pending_idx')
      .on(table.nextAttemptAt)
      .where(sql`${table.dispatchedAt} IS NULL`),
    index('order_transition_outbox_order_idx').on(table.orderId),
  ],
);

/**
 * One row per order whose stock was put back on the shelf (migration 0029,
 * audit M-13). `OrdersRepository.applyTransition` inserts it with
 * ON CONFLICT DO NOTHING in the transition tx and only restores
 * `dispensary_listings.quantity_available` when the insert produced a row,
 * so the restore is one-shot per order.
 */
export const orderInventoryRestorations = pgTable('order_inventory_restorations', {
  orderId: uuid('order_id')
    .primaryKey()
    .references(() => orders.id, { onDelete: 'cascade' }),
  eventId: uuid('event_id').notNull(),
  toStatus: orderStatus('to_status').notNull(),
  restoredAt: timestamp('restored_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

/**
 * Client-supplied `Idempotency-Key` values from `POST /v1/carts/:id/checkout`
 * (migration 0036, audit M-4). One row per (customer, key), written in the
 * same transaction that creates the order, so a retried checkout resolves to
 * the order the first attempt created instead of creating (and charging) a
 * second one. Kept out of `orders` so the order row shape is unchanged.
 * `cart_id` lets a replay against a different cart be refused (422).
 */
export const checkoutIdempotencyKeys = pgTable(
  'checkout_idempotency_keys',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .unique('checkout_idempotency_keys_order_uq')
      .references(() => orders.id, { onDelete: 'cascade' }),
    /** The cart this key checked out. No FK: that checkout deleted the cart. */
    cartId: uuid('cart_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'checkout_idempotency_keys_pkey',
      columns: [table.userId, table.idempotencyKey],
    }),
    check(
      'checkout_idempotency_keys_key_len',
      sql`char_length(${table.idempotencyKey}) BETWEEN 1 AND 255`,
    ),
  ],
);

export type CheckoutIdempotencyKey = typeof checkoutIdempotencyKeys.$inferSelect;

export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;
export type OrderItem = typeof orderItems.$inferSelect;
export type NewOrderItem = typeof orderItems.$inferInsert;
export type OrderEvent = typeof orderEvents.$inferSelect;
export type NewOrderEvent = typeof orderEvents.$inferInsert;
export type OrderStatusHistoryRow = typeof orderStatusHistory.$inferSelect;
export type NewOrderStatusHistoryRow = typeof orderStatusHistory.$inferInsert;
export type OrderTransitionOutboxRow = typeof orderTransitionOutbox.$inferSelect;
export type NewOrderTransitionOutboxRow = typeof orderTransitionOutbox.$inferInsert;
