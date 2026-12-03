import { sql } from 'drizzle-orm';
import { type OrderStatus } from '../schema/enums.js';
import { BaseRepository } from './base.js';

/**
 * One-shot stock restore for an order leaving the fulfilment path
 * (`canceled`, `returned_to_store`, …). Backed by the
 * `order_inventory_restorations` ledger (migrations 0029 / 0030): the
 * primary key on `order_id` makes the restore happen at most once per
 * order no matter how many code paths ask for it — the explicit driver
 * return / vendor cancel callers here, and the in-transition hook the
 * order-events package adds to `OrdersRepository.applyTransition`.
 *
 * MUST run inside the same transaction as the status transition it
 * follows, so a rolled-back transition never leaves stock restored.
 *
 * Raw SQL on purpose: the ledger is shared with another package's Drizzle
 * schema, and keeping this repository free of a second table definition
 * avoids two diverging declarations of one table.
 */
export class OrderInventoryRestorationsRepository extends BaseRepository {
  /**
   * Insert the ledger row for `orderId` (tagged with the order's most
   * recent `order_events` id, the transition that just ran in this tx)
   * and, only when the insert produced a row, add every `order_items`
   * quantity back onto its listing. Returns `true` when stock was
   * restored by this call, `false` when an earlier call already did.
   */
  async restoreForOrder(orderId: string, toStatus: OrderStatus): Promise<boolean> {
    const marked = await this.db.execute<{ order_id: string }>(sql`
      INSERT INTO order_inventory_restorations (order_id, event_id, to_status)
      SELECT ${orderId}::uuid, e.id, ${toStatus}::order_status
      FROM order_events AS e
      WHERE e.order_id = ${orderId}::uuid
      ORDER BY e.occurred_at DESC, e.id DESC
      LIMIT 1
      ON CONFLICT (order_id) DO NOTHING
      RETURNING order_id
    `);
    if (marked.length === 0) return false;
    await this.db.execute(sql`
      UPDATE dispensary_listings AS l
      SET quantity_available = l.quantity_available + r.qty,
          updated_at = now()
      FROM (
        SELECT listing_id, SUM(quantity)::int AS qty
        FROM order_items
        WHERE order_id = ${orderId}::uuid
        GROUP BY listing_id
      ) AS r
      WHERE l.id = r.listing_id
    `);
    return true;
  }
}
