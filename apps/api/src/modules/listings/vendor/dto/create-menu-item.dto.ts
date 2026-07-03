/**
 * Combined "create a menu item" DTO.
 *
 *   POST /v1/vendor/listings/with-product
 *
 * The vendor portal's unified Menu surface hides the product-vs-listing split:
 * the operator fills in one form and gets a sellable row. On the wire that is
 * still two resources — a vendor-owned `products` row and its
 * `dispensary_listings` row — created in ONE transaction so a failed listing
 * insert never leaves an orphaned product behind.
 *
 * Both halves reuse existing schemas rather than re-declaring fields:
 *
 *   - `product` is `CreateProductRequestSchema` verbatim, so the beverage
 *     statutory caps (≤10 mg THC/serving, ≤2 servings/container,
 *     Minn. Stat. § 342.46) are byte-for-byte identical to every other product
 *     admission path — a third copy of those constants is exactly the drift the
 *     compliance header warns against.
 *   - `listing` is the price/inventory field set from `create-listing.dto.ts`
 *     minus `productId` (the product is created in the same request) and minus
 *     `imageKeys` (a brand-new listing has no override gallery — its photos live
 *     on the product it was created with; the vendor can add per-listing
 *     override images later via PATCH).
 */
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { CreateProductRequestSchema } from '../../../catalog/admin/dto/create-product.dto.js';
import { ListingFields, compareAtPriceOk } from './create-listing.dto.js';

export const CreateMenuItemListingSchema = z
  .object({
    sku: ListingFields.sku,
    priceCents: ListingFields.priceCents,
    compareAtPriceCents: ListingFields.compareAtPriceCents,
    quantityAvailable: ListingFields.quantityAvailable,
    metrcPackageTag: ListingFields.metrcPackageTag,
  })
  .strict()
  .refine(compareAtPriceOk, {
    message: 'compareAtPriceCents must be strictly greater than priceCents',
    path: ['compareAtPriceCents'],
  });

export const CreateMenuItemRequestSchema = z
  .object({
    product: CreateProductRequestSchema,
    listing: CreateMenuItemListingSchema,
  })
  .strict();

export type CreateMenuItemRequest = z.infer<typeof CreateMenuItemRequestSchema>;

export class CreateMenuItemRequestDto extends createZodDto(CreateMenuItemRequestSchema) {}
