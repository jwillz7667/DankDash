import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { dispensaries } from './dispensaries.js';
import { disputeCategory, disputeStatus } from './enums.js';
import { users } from './identity.js';
import { orders } from './orders.js';
import { refunds } from './payments.js';

/**
 * Order disputes — the consumer support loop on a delivered order.
 *
 * A customer reports a problem (missing/wrong item, quality, late, other)
 * within {@link DISPUTE_WINDOW_HOURS} of delivery; the row is created in the
 * same transaction that fires the order's `DISPUTE_OPENED` transition. A
 * vendor or admin later resolves it, either by issuing a refund through the
 * existing refund flow (`status = 'resolved_refund'`, `resolution_refund_id`
 * links the created refund) or by recording a no-action decision
 * (`status = 'resolved_no_action'`, `resolution_note` required).
 *
 * `order_id` is UNIQUE — at most one dispute per order. A resolved order
 * returns to `delivered`, but the UNIQUE constraint still blocks a second
 * dispute row, so re-disputing is a 409 rather than an unbounded thread.
 *
 * `dispensary_id` is denormalised off the order (immutable — an order never
 * changes dispensary) so the vendor "open disputes" queue is a single
 * indexed scan (`dispensary_id, status`) instead of a join through `orders`.
 */
export const orderDisputes = pgTable(
  'order_disputes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .unique()
      .references(() => orders.id, { onDelete: 'restrict' }),
    dispensaryId: uuid('dispensary_id')
      .notNull()
      .references(() => dispensaries.id, { onDelete: 'restrict' }),
    openedByUserId: uuid('opened_by_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    category: disputeCategory('category').notNull(),
    description: text('description').notNull(),
    status: disputeStatus('status').notNull().default('open'),
    resolutionNote: text('resolution_note'),
    resolutionRefundId: uuid('resolution_refund_id').references(() => refunds.id, {
      onDelete: 'set null',
    }),
    resolvedByUserId: uuid('resolved_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    // Bounded free text — mirrors the Zod ceiling on the API boundary so a
    // direct DB write cannot store an unbounded blob.
    check(
      'order_disputes_description_len',
      sql`char_length(${table.description}) BETWEEN 1 AND 2000`,
    ),
    // Vendor "open disputes" queue: WHERE dispensary_id = ? AND status = ?.
    index('order_disputes_dispensary_status_idx').on(
      table.dispensaryId,
      table.status,
      table.createdAt,
    ),
  ],
);

export type OrderDispute = typeof orderDisputes.$inferSelect;
export type NewOrderDispute = typeof orderDisputes.$inferInsert;
