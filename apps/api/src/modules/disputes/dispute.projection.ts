import type { DisputeResponse, VendorDisputeSummary } from './dto/index.js';
import type { DisputeWithOrderRow, OrderDispute } from '@dankdash/db';

/**
 * Projects a persisted `order_disputes` row onto the wire `DisputeResponse`.
 * Dates are ISO-8601 with offset; nullable columns pass through as `null`.
 */
export function projectDispute(row: OrderDispute): DisputeResponse {
  return {
    id: row.id,
    orderId: row.orderId,
    dispensaryId: row.dispensaryId,
    openedByUserId: row.openedByUserId,
    category: row.category,
    description: row.description,
    status: row.status,
    resolutionNote: row.resolutionNote,
    resolutionRefundId: row.resolutionRefundId,
    resolvedByUserId: row.resolvedByUserId,
    resolvedAt: row.resolvedAt === null ? null : row.resolvedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function projectVendorDisputeSummary(row: DisputeWithOrderRow): VendorDisputeSummary {
  return {
    ...projectDispute(row),
    orderShortCode: row.orderShortCode,
    orderTotalCents: row.orderTotalCents,
    orderDeliveredAt: row.orderDeliveredAt === null ? null : row.orderDeliveredAt.toISOString(),
  };
}
