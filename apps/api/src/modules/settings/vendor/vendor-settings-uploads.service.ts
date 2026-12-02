/**
 * Mints presigned R2 uploads for vendor brand assets (storefront hero +
 * logo).
 *
 * Flow mirrors the listing-image uploader: mint a presigned PUT for a
 * strict-shape key under the dispensary's own `brand/` family, the browser
 * uploads straight to R2, then the portal PATCHes the dispensary's
 * `heroImageKey` / `logoImageKey` with the returned `objectKey`.
 * VendorSettingsService re-validates the key and the stored object before
 * persisting it.
 */
import { Injectable } from '@nestjs/common';
import { UploadedImageKeysService } from '../../storage/uploaded-image-keys.service.js';
import type {
  ImageUploadRequest,
  ImageUploadResponse,
} from '../../listings/vendor/dto/image-upload.dto.js';
import type { VendorContext } from '../../listings/vendor/vendor-context.types.js';

@Injectable()
export class VendorSettingsUploadsService {
  constructor(private readonly images: UploadedImageKeysService) {}

  createUpload(ctx: VendorContext, body: ImageUploadRequest): Promise<ImageUploadResponse> {
    return this.images.createUploadTicket(ctx.dispensaryId, 'brand', body);
  }
}
