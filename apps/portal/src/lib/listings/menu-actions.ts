/**
 * Contract the unified Menu surface uses. Superset of {@link VendorListingActions}
 * (list / patch / remove / sync / listing-image upload) plus the three product
 * capabilities the full-item editor needs:
 *
 *   - `createItem`  — the combined product+listing create (POST
 *                     /v1/vendor/listings/with-product).
 *   - `getProduct`  — hydrate the full product form on edit-open (the menu list
 *                     row carries only a compact product summary).
 *   - `patchProduct` + `requestProductImageUpload` — edit product-level fields
 *                     (name, potency, photos, …) for vendor-owned products.
 *
 * Factored as an interface so production wires the Next server actions while
 * tests inject in-memory fakes (mirrors VendorListingActions / VendorProductActions).
 */
import type { VendorListingActions } from './listing-actions.js';
import type { ImageUploadTicket, UploadableImageType } from '../api/image-uploads.js';
import type { CreateMenuItemInput, VendorListingWithProduct } from '../api/vendor-listings.js';
import type { PatchVendorProductInput, VendorProduct } from '../api/vendor-products.js';

export interface VendorMenuActions extends VendorListingActions {
  readonly createItem: (input: CreateMenuItemInput) => Promise<VendorListingWithProduct>;
  readonly getProduct: (id: string) => Promise<VendorProduct>;
  readonly patchProduct: (id: string, patch: PatchVendorProductInput) => Promise<VendorProduct>;
  readonly requestProductImageUpload: (
    contentType: UploadableImageType,
    contentLength: number,
  ) => Promise<ImageUploadTicket>;
}
