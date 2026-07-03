/**
 * Typed surface for the vendor dispute endpoints.
 *
 * Mirrors the wire shape from
 * `apps/api/src/modules/disputes/dto/dispute.dto.ts`:
 *
 *   GET  /v1/vendor/disputes                    → {@link listVendorDisputes}
 *   GET  /v1/vendor/orders/:id/dispute          → {@link getVendorDispute}
 *   POST /v1/vendor/orders/:id/dispute/resolve  → {@link resolveVendorDispute}
 *
 * Hand-mirrored (not imported from the API package) for the same reason
 * as `vendor-orders.ts` — keeping NestJS decorator metadata out of the
 * browser bundle. A drift shows up as a typecheck failure at the call site.
 */
import type { ApiClient } from './client.js';

export type DisputeCategory = 'missing_item' | 'wrong_item' | 'quality' | 'late' | 'other';
export type DisputeStatus = 'open' | 'resolved_refund' | 'resolved_no_action' | 'withdrawn';
export type DisputeResolution = 'refund' | 'no_action';

export interface VendorDispute {
  readonly id: string;
  readonly orderId: string;
  readonly dispensaryId: string;
  readonly openedByUserId: string;
  readonly category: DisputeCategory;
  readonly description: string;
  readonly status: DisputeStatus;
  readonly resolutionNote: string | null;
  readonly resolutionRefundId: string | null;
  readonly resolvedByUserId: string | null;
  readonly resolvedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface VendorDisputeSummary extends VendorDispute {
  readonly orderShortCode: string;
  readonly orderTotalCents: number;
  readonly orderDeliveredAt: string | null;
}

export interface VendorDisputeListResult {
  readonly disputes: readonly VendorDisputeSummary[];
  readonly nextCursor: string | null;
}

export interface ResolveDisputeInput {
  readonly resolution: DisputeResolution;
  readonly resolutionNote?: string;
  readonly refundAmountCents?: number;
}

export interface ListVendorDisputesParams {
  readonly status?: DisputeStatus;
  readonly cursor?: string;
  readonly limit?: number;
}

export async function listVendorDisputes(
  client: ApiClient,
  params: ListVendorDisputesParams = {},
): Promise<VendorDisputeListResult> {
  return client.request<VendorDisputeListResult>('/v1/vendor/disputes', {
    query: {
      status: params.status,
      cursor: params.cursor,
      limit: params.limit,
    },
  });
}

export async function getVendorDispute(client: ApiClient, orderId: string): Promise<VendorDispute> {
  const { dispute } = await client.request<{ dispute: VendorDispute }>(
    `/v1/vendor/orders/${encodeURIComponent(orderId)}/dispute`,
  );
  return dispute;
}

export async function resolveVendorDispute(
  client: ApiClient,
  orderId: string,
  input: ResolveDisputeInput,
): Promise<VendorDispute> {
  const { dispute } = await client.request<{ dispute: VendorDispute }>(
    `/v1/vendor/orders/${encodeURIComponent(orderId)}/dispute/resolve`,
    { method: 'POST', body: input },
  );
  return dispute;
}

const CATEGORY_LABEL: Readonly<Record<DisputeCategory, string>> = {
  missing_item: 'Missing item',
  wrong_item: 'Wrong item',
  quality: 'Quality issue',
  late: 'Late delivery',
  other: 'Other',
};

export function disputeCategoryLabel(category: DisputeCategory): string {
  return CATEGORY_LABEL[category];
}

const STATUS_LABEL: Readonly<Record<DisputeStatus, string>> = {
  open: 'Open',
  resolved_refund: 'Refunded',
  resolved_no_action: 'No action',
  withdrawn: 'Withdrawn',
};

export function disputeStatusLabel(status: DisputeStatus): string {
  return STATUS_LABEL[status];
}
