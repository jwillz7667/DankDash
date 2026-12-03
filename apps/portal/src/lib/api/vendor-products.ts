/**
 * Typed surface for the vendor product-authoring endpoints
 * (`/v1/vendor/products`). Mirrors the API ProductResponse + the
 * Create/Patch product DTOs, hand-mirrored to keep NestJS metadata out of the
 * Next bundle (same rationale as the other vendor-*.ts clients).
 *
 * Numeric potency/weight ride as DECIMAL STRINGS end-to-end (the API stores
 * NUMERIC(10,3)); the editor parses/formats them but never does float math.
 */
import type { ApiClient } from './client.js';
import type { ImageUploadTicket, UploadableImageType } from './image-uploads.js';

export type ProductType =
  | 'flower'
  | 'preroll'
  | 'infused_preroll'
  | 'vape'
  | 'edible'
  | 'beverage'
  | 'concentrate'
  | 'tincture'
  | 'topical'
  | 'accessory'
  | 'seed'
  | 'clone';

export type StrainType = 'indica' | 'sativa' | 'hybrid' | 'cbd' | 'balanced';

export interface VendorProduct {
  readonly id: string;
  readonly categoryId: string;
  readonly brand: string;
  readonly name: string;
  readonly description: string | null;
  readonly productType: ProductType;
  readonly strainType: StrainType | null;
  readonly thcMgPerUnit: string;
  readonly cbdMgPerUnit: string;
  readonly weightGramsPerUnit: string;
  readonly servingCount: number | null;
  readonly thcMgPerServing: string | null;
  readonly imageKeys: readonly string[];
  readonly effectsTags: readonly string[];
  readonly flavorTags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * True when this is a SHARED admin-catalog product the store merely lists
   * (returned by GET). The Menu editor still presents it as editable; the first
   * save forks a private, store-owned copy (see the copy-on-write fork). A
   * product the store owns — including one PATCH just returned after forking —
   * is `false`.
   */
  readonly shared: boolean;
}

/** Create body — mirrors CreateProductRequest. dispensary ownership is header-derived. */
export interface CreateVendorProductInput {
  readonly categoryId: string;
  readonly brand: string;
  readonly name: string;
  readonly description?: string | null;
  readonly productType: ProductType;
  readonly strainType?: StrainType | null;
  readonly thcMgPerUnit: string;
  readonly cbdMgPerUnit?: string;
  readonly weightGramsPerUnit?: string;
  readonly servingCount?: number | null;
  readonly thcMgPerServing?: string | null;
  readonly imageKeys?: readonly string[];
  readonly effectsTags?: readonly string[];
  readonly flavorTags?: readonly string[];
}

/** Patch body — every field optional plus isActive; mirrors PatchProductRequest. */
export type PatchVendorProductInput = Partial<CreateVendorProductInput> & {
  readonly isActive?: boolean;
};

/** A product category the editor offers in its category picker. */
export interface ProductCategory {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly parentId: string | null;
  readonly displayOrder: number;
}

/** GET /v1/categories — public, flat, ordered by display order. */
export async function listProductCategories(
  client: ApiClient,
): Promise<readonly ProductCategory[]> {
  const res = await client.request<{ categories: readonly ProductCategory[] }>('/v1/categories');
  return res.categories;
}

export async function listVendorProducts(
  client: ApiClient,
): Promise<{ products: readonly VendorProduct[] }> {
  return client.request<{ products: readonly VendorProduct[] }>('/v1/vendor/products');
}

export async function createVendorProduct(
  client: ApiClient,
  body: CreateVendorProductInput,
): Promise<VendorProduct> {
  return client.request<VendorProduct>('/v1/vendor/products', { method: 'POST', body });
}

/**
 * GET /v1/vendor/products/:id — the full vendor-owned product. The unified
 * Menu editor calls this on open (for a vendor-owned listing) to hydrate every
 * field the compact list-row product summary omits (description, cbd, servings,
 * tags). 404s for a global catalog product the vendor doesn't own.
 */
export async function getVendorProduct(
  client: ApiClient,
  productId: string,
): Promise<VendorProduct> {
  return client.request<VendorProduct>(`/v1/vendor/products/${encodeURIComponent(productId)}`);
}

export async function patchVendorProduct(
  client: ApiClient,
  productId: string,
  body: PatchVendorProductInput,
): Promise<VendorProduct> {
  return client.request<VendorProduct>(`/v1/vendor/products/${encodeURIComponent(productId)}`, {
    method: 'PATCH',
    body,
  });
}

export async function deleteVendorProduct(client: ApiClient, productId: string): Promise<void> {
  await client.request<unknown>(`/v1/vendor/products/${encodeURIComponent(productId)}`, {
    method: 'DELETE',
  });
}

/** POST /v1/vendor/products/image-uploads — presign a product photo upload. */
export async function requestProductImageUpload(
  client: ApiClient,
  contentType: UploadableImageType,
  contentLength: number,
): Promise<ImageUploadTicket> {
  return client.request<ImageUploadTicket>('/v1/vendor/products/image-uploads', {
    method: 'POST',
    body: { contentType, contentLength },
  });
}
