'use server';

/**
 * Next.js server actions for the vendor product-authoring surface. Each action
 * builds a request-scoped ApiClient from the Auth.js session and proxies to the
 * typed call in lib/api/vendor-products.ts — the access token never leaves the
 * server runtime. Same `buildServerApiClient` no-dispensary-context guard as
 * the listings/settings actions.
 */
import { parseActionInput, vendorActionClient } from '../actions/guard.js';
import {
  CreateVendorProductInputSchema,
  IdSchema,
  ImageContentLengthSchema,
  ImageContentTypeSchema,
  PatchVendorProductInputSchema,
} from '../actions/schemas.js';
import {
  createVendorProduct,
  deleteVendorProduct,
  getVendorProduct,
  listVendorProducts,
  patchVendorProduct,
  requestProductImageUpload,
  type CreateVendorProductInput,
  type PatchVendorProductInput,
  type VendorProduct,
} from '../api/vendor-products.js';
import { NoDispensaryContextError } from '../listings/actions-errors.js';
import type { ApiClient } from '../api/client.js';
import type { ImageUploadTicket, UploadableImageType } from '../api/image-uploads.js';

async function authedClient(): Promise<ApiClient> {
  return vendorActionClient({
    noContextError: () => new NoDispensaryContextError(),
  });
}

export async function listVendorProductsAction(): Promise<readonly VendorProduct[]> {
  const result = await listVendorProducts(await authedClient());
  return result.products;
}

export async function createVendorProductAction(
  input: CreateVendorProductInput,
): Promise<VendorProduct> {
  return createVendorProduct(
    await authedClient(),
    parseActionInput(CreateVendorProductInputSchema, input, 'input'),
  );
}

export async function getVendorProductAction(id: string): Promise<VendorProduct> {
  return getVendorProduct(await authedClient(), parseActionInput(IdSchema, id, 'id'));
}

export async function patchVendorProductAction(
  id: string,
  input: PatchVendorProductInput,
): Promise<VendorProduct> {
  return patchVendorProduct(
    await authedClient(),
    parseActionInput(IdSchema, id, 'id'),
    parseActionInput(PatchVendorProductInputSchema, input, 'input'),
  );
}

export async function deleteVendorProductAction(id: string): Promise<void> {
  return deleteVendorProduct(await authedClient(), parseActionInput(IdSchema, id, 'id'));
}

export async function requestProductImageUploadAction(
  contentType: UploadableImageType,
  contentLength: number,
): Promise<ImageUploadTicket> {
  return requestProductImageUpload(
    await authedClient(),
    parseActionInput(ImageContentTypeSchema, contentType, 'contentType'),
    parseActionInput(ImageContentLengthSchema, contentLength, 'contentLength'),
  );
}
