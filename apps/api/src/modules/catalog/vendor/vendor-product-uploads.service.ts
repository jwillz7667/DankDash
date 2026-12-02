/**
 * Mints presigned R2 uploads for vendor-authored product images.
 *
 * Identical contract to the listing/brand uploaders: mint a presigned PUT for
 * a strict-shape key under the dispensary's own `products/` family, the
 * browser uploads straight to R2, then the returned `objectKey` is persisted
 * on the product's `imageKeys` via PATCH /v1/vendor/products/:id, where
 * VendorProductsService re-validates the key and the stored object.
 */
import { Injectable } from '@nestjs/common';
import { UploadedImageKeysService } from '../../storage/uploaded-image-keys.service.js';
import type {
  ImageUploadRequest,
  ImageUploadResponse,
} from '../../listings/vendor/dto/image-upload.dto.js';
import type { VendorContext } from '../../listings/vendor/vendor-context.types.js';

@Injectable()
export class VendorProductUploadsService {
  constructor(private readonly images: UploadedImageKeysService) {}

  createUpload(ctx: VendorContext, body: ImageUploadRequest): Promise<ImageUploadResponse> {
    return this.images.createUploadTicket(ctx.dispensaryId, 'products', body);
  }
}
