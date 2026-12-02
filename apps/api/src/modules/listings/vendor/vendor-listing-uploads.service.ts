/**
 * Mints presigned R2 uploads for vendor listing images.
 *
 * Flow: the portal asks for an upload slot, this service mints a key of the
 * strict shape `dispensaries/<id>/listings/<uuidv7>.<ext>` and returns a
 * presigned PUT, the browser uploads the file straight to R2, and the portal
 * PATCHes the listing's `imageKeys` with the returned `objectKey`.
 * VendorListingsService then re-validates the key shape and HEADs the stored
 * object (existence, size, type) before persisting it, so a forged PATCH can
 * never bind a listing to a foreign or oversized object.
 */
import { Injectable } from '@nestjs/common';
import { UploadedImageKeysService } from '../../storage/uploaded-image-keys.service.js';
import type { ImageUploadRequest, ImageUploadResponse } from './dto/image-upload.dto.js';
import type { VendorContext } from './vendor-context.types.js';

@Injectable()
export class VendorListingUploadsService {
  constructor(private readonly images: UploadedImageKeysService) {}

  createUpload(ctx: VendorContext, body: ImageUploadRequest): Promise<ImageUploadResponse> {
    return this.images.createUploadTicket(ctx.dispensaryId, 'listings', body);
  }
}
