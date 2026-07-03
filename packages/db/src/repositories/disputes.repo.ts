import { RepositoryError } from '@dankdash/types';
import { and, desc, eq, lt, or } from 'drizzle-orm';
import { orderDisputes, type NewOrderDispute, type OrderDispute } from '../schema/disputes.js';
import { type DisputeStatus } from '../schema/enums.js';
import { orders } from '../schema/orders.js';
import { BaseRepository, newId } from './base.js';

/**
 * A dispute joined with the order context the vendor queue renders — short
 * code, order total (drives the pre-filled refund amount), and delivery
 * time. Keeps the portal list to a single round trip.
 */
export interface DisputeWithOrderRow extends OrderDispute {
  readonly orderShortCode: string;
  readonly orderTotalCents: number;
  readonly orderDeliveredAt: Date | null;
}

/**
 * Fields a resolution writes. `status` moves `open` → `resolved_*`;
 * `resolutionRefundId` links the refund created through the refund flow on
 * the refund path. Written under the order row lock inside the same tx as
 * the `DISPUTE_RESOLVED` order transition.
 */
export interface DisputeResolutionPatch {
  readonly status: Extract<DisputeStatus, 'resolved_refund' | 'resolved_no_action' | 'withdrawn'>;
  readonly resolutionNote: string | null;
  readonly resolutionRefundId: string | null;
  readonly resolvedByUserId: string;
  readonly resolvedAt: Date;
}

export class OrderDisputesRepository extends BaseRepository {
  async findByOrderId(orderId: string): Promise<OrderDispute | null> {
    const [row] = await this.db
      .select()
      .from(orderDisputes)
      .where(eq(orderDisputes.orderId, orderId))
      .limit(1);
    return row ?? null;
  }

  async create(
    input: Omit<NewOrderDispute, 'id'> & { readonly id?: string },
  ): Promise<OrderDispute> {
    const [row] = await this.db
      .insert(orderDisputes)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('order_disputes insert returned no row');
    return row;
  }

  /**
   * Applies a resolution to an OPEN dispute for the given order. The
   * `status = 'open'` guard in the WHERE makes the flip idempotent under a
   * race — a second concurrent resolve matches zero rows and returns null,
   * which the caller surfaces as `DISPUTE_ALREADY_RESOLVED`.
   */
  async resolve(orderId: string, patch: DisputeResolutionPatch): Promise<OrderDispute | null> {
    const [row] = await this.db
      .update(orderDisputes)
      .set({
        status: patch.status,
        resolutionNote: patch.resolutionNote,
        resolutionRefundId: patch.resolutionRefundId,
        resolvedByUserId: patch.resolvedByUserId,
        resolvedAt: patch.resolvedAt,
        updatedAt: patch.resolvedAt,
      })
      .where(and(eq(orderDisputes.orderId, orderId), eq(orderDisputes.status, 'open')))
      .returning();
    return row ?? null;
  }

  /**
   * Cursor-paginated dispute list for a dispensary, newest-first, joined
   * with order context. Ordered by `(created_at DESC, id DESC)` against the
   * `order_disputes_dispensary_status_idx`. `status` filters the queue
   * (the portal defaults to `open`); omit it to list every dispute.
   */
  async listForDispensary(input: {
    readonly dispensaryId: string;
    readonly status: DisputeStatus | null;
    readonly limit: number;
    readonly cursor: { readonly createdAt: Date; readonly id: string } | null;
  }): Promise<readonly DisputeWithOrderRow[]> {
    const statusPredicate =
      input.status === null ? undefined : eq(orderDisputes.status, input.status);
    const cursorPredicate =
      input.cursor === null
        ? undefined
        : or(
            lt(orderDisputes.createdAt, input.cursor.createdAt),
            and(
              eq(orderDisputes.createdAt, input.cursor.createdAt),
              lt(orderDisputes.id, input.cursor.id),
            ),
          );
    const wheres = [
      eq(orderDisputes.dispensaryId, input.dispensaryId),
      statusPredicate,
      cursorPredicate,
    ].filter((clause): clause is Exclude<typeof clause, undefined> => clause !== undefined);

    const rows = await this.db
      .select({
        dispute: orderDisputes,
        orderShortCode: orders.shortCode,
        orderTotalCents: orders.totalCents,
        orderDeliveredAt: orders.deliveredAt,
      })
      .from(orderDisputes)
      .innerJoin(orders, eq(orders.id, orderDisputes.orderId))
      .where(wheres.length === 1 ? wheres[0] : and(...wheres))
      .orderBy(desc(orderDisputes.createdAt), desc(orderDisputes.id))
      .limit(input.limit + 1);

    return rows.map((r) => ({
      ...r.dispute,
      orderShortCode: r.orderShortCode,
      orderTotalCents: r.orderTotalCents,
      orderDeliveredAt: r.orderDeliveredAt,
    }));
  }
}
