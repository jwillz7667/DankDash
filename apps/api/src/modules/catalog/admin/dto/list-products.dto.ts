/**
 * GET /v1/admin/products — admin catalog listing across ownership (audit
 * L-11). The public browse and the vendor surface never show an admin another
 * tenant's private products or forks; this does, so takedowns and potency
 * corrections can reach them.
 *
 *   ownership       — `all` (default), `shared` (admin catalog only) or
 *                     `vendor` (vendor-owned, forks included).
 *   dispensaryId    — narrows to one owning dispensary.
 *   includeDeleted  — `true` to include tombstoned rows (default `false`).
 *   limit / offset  — page window; limit 1..100, default 50.
 */
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { ProductResponseSchema } from '../../dto/index.js';

export const ListAdminProductsQuerySchema = z
  .object({
    ownership: z.enum(['all', 'shared', 'vendor']).default('all'),
    dispensaryId: z.string().uuid().optional(),
    includeDeleted: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export type ListAdminProductsQuery = z.infer<typeof ListAdminProductsQuerySchema>;

export class ListAdminProductsQueryDto extends createZodDto(ListAdminProductsQuerySchema) {}

/**
 * One product as an admin sees it: the public product fields (without lab
 * results, which the detail read carries) plus ownership, lineage and state.
 */
export const AdminProductSummarySchema = ProductResponseSchema.omit({ labResults: true })
  .extend({
    createdByDispensaryId: z.string().uuid().nullable(),
    sourceProductId: z.string().uuid().nullable(),
    isActive: z.boolean(),
    deletedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export type AdminProductSummary = z.infer<typeof AdminProductSummarySchema>;

export const AdminProductListResponseSchema = z
  .object({
    products: z.array(AdminProductSummarySchema).readonly(),
    page: z
      .object({
        limit: z.number().int(),
        offset: z.number().int(),
        total: z.number().int(),
      })
      .strict(),
  })
  .strict();

export type AdminProductListResponse = z.infer<typeof AdminProductListResponseSchema>;
