/**
 * Request/response contracts for the order-dispute surface.
 *
 *   POST /v1/orders/:id/dispute
 *     body → { category, description }
 *     201  → { dispute: DisputeResponse }
 *
 *   GET  /v1/orders/:id/dispute            → { dispute: DisputeResponse }
 *   GET  /v1/vendor/disputes?status&cursor → { disputes: VendorDisputeSummary[], nextCursor }
 *
 *   POST /v1/vendor/orders/:id/dispute/resolve
 *     body → { resolution: 'refund' | 'no_action', resolutionNote?, refundAmountCents? }
 *     200  → { dispute: DisputeResponse }
 *
 * The dispute status (`resolved_refund` / `resolved_no_action`) is the record
 * of the outcome; on the refund path the created refund is linked via
 * `resolutionRefundId`. Money is integer cents throughout.
 */
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const DisputeCategorySchema = z.enum([
  'missing_item',
  'wrong_item',
  'quality',
  'late',
  'other',
]);
export type DisputeCategoryDto = z.infer<typeof DisputeCategorySchema>;

export const DisputeStatusSchema = z.enum([
  'open',
  'resolved_refund',
  'resolved_no_action',
  'withdrawn',
]);
export type DisputeStatusDto = z.infer<typeof DisputeStatusSchema>;

/**
 * How long after delivery a customer may still open a dispute. Measured from
 * `orders.delivered_at`. Not a compliance limit — a product/support policy —
 * so it lives here rather than in `@dankdash/compliance`.
 */
export const DISPUTE_WINDOW_HOURS = 48;

export const OpenDisputeRequestSchema = z
  .object({
    category: DisputeCategorySchema,
    description: z.string().trim().min(1).max(2000),
  })
  .strict();
export type OpenDisputeRequest = z.infer<typeof OpenDisputeRequestSchema>;
export class OpenDisputeRequestDto extends createZodDto(OpenDisputeRequestSchema) {}

export const ResolveDisputeRequestSchema = z
  .object({
    resolution: z.enum(['refund', 'no_action']),
    resolutionNote: z.string().trim().min(1).max(2000).optional(),
    /**
     * Refund amount in cents. Optional — the service defaults it to the order
     * total when omitted on the refund path. Ignored on the no-action path.
     */
    refundAmountCents: z.number().int().positive().max(2_000_000).optional(),
  })
  .strict();
export type ResolveDisputeRequest = z.infer<typeof ResolveDisputeRequestSchema>;
export class ResolveDisputeRequestDto extends createZodDto(ResolveDisputeRequestSchema) {}

export const DisputeResponseSchema = z
  .object({
    id: z.string().uuid(),
    orderId: z.string().uuid(),
    dispensaryId: z.string().uuid(),
    openedByUserId: z.string().uuid(),
    category: DisputeCategorySchema,
    description: z.string(),
    status: DisputeStatusSchema,
    resolutionNote: z.string().nullable(),
    resolutionRefundId: z.string().uuid().nullable(),
    resolvedByUserId: z.string().uuid().nullable(),
    resolvedAt: z.string().datetime({ offset: true }).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type DisputeResponse = z.infer<typeof DisputeResponseSchema>;

export const DisputeEnvelopeResponseSchema = z.object({ dispute: DisputeResponseSchema }).strict();
export type DisputeEnvelopeResponse = z.infer<typeof DisputeEnvelopeResponseSchema>;

/**
 * Vendor queue row — the dispute plus the order context the portal renders
 * (short code, total that pre-fills the refund amount, delivery time).
 */
export const VendorDisputeSummarySchema = DisputeResponseSchema.extend({
  orderShortCode: z.string(),
  orderTotalCents: z.number().int().nonnegative(),
  orderDeliveredAt: z.string().datetime({ offset: true }).nullable(),
}).strict();
export type VendorDisputeSummary = z.infer<typeof VendorDisputeSummarySchema>;

export const VendorDisputeListResponseSchema = z
  .object({
    disputes: z.array(VendorDisputeSummarySchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type VendorDisputeListResponse = z.infer<typeof VendorDisputeListResponseSchema>;

export const ListVendorDisputesQuerySchema = z
  .object({
    status: DisputeStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).optional(),
  })
  .strict();
export type ListVendorDisputesQuery = z.infer<typeof ListVendorDisputesQuerySchema>;
export class ListVendorDisputesQueryDto extends createZodDto(ListVendorDisputesQuerySchema) {}
