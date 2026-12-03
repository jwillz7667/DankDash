/**
 * Mint and bind vendor image uploads (audit L-10, L-16).
 *
 *   createUploadTicket — mints a strict-shape key under the caller's own
 *                        dispensary and family, and presigns a PUT that signs
 *                        Content-Type and the exact Content-Length the client
 *                        declared (required, at most MAX_IMAGE_BYTES), valid
 *                        for UPLOAD_TICKET_TTL_SEC.
 *   assertBindable     — gate for every PATCH/POST that persists image keys.
 *                        Keys already on the baseline row (the persisted row,
 *                        or a fork's shared source) pass untouched. Every NEW
 *                        key must (1) match the strict minted shape for the
 *                        caller's dispensary and an allowed family, and
 *                        (2) exist in R2 with a size at or under the ceiling
 *                        and the content type its extension implies. An
 *                        oversized or mistyped object written within the
 *                        ticket window is deleted before the 422 so it cannot
 *                        be served later; an older one is only refused (see
 *                        assertUploadedObjectAcceptable).
 *
 * Size enforcement layers. A presigned PUT cannot carry a content-length-range
 * policy, so the ticket signs the exact declared length: R2 refuses any other
 * body size, which bounds every object a ticket can create, bound or not, to
 * MAX_IMAGE_BYTES. The HEAD at bind time re-checks the stored object.
 *
 * Accepted limitation: the presigned URL stays usable until it expires, also
 * after the key was bound. Within that window the holder can PUT again to the
 * same key, but only a body of the same signed length and Content-Type, so a
 * bound object can be swapped for another image of the same size and type,
 * never for an oversized or non-image object. The short ticket TTL bounds the
 * window. Each unbound ticket can leave at most one MAX_IMAGE_BYTES object;
 * ticket minting is rate limited with the rest of the vendor API.
 */
import { R2Storage, type ObjectHead } from '@dankdash/storage';
import { ValidationError } from '@dankdash/types';
import { Injectable, Logger } from '@nestjs/common';
import {
  EXTENSION_CONTENT_TYPES,
  MAX_IMAGE_BYTES,
  isDispensaryImageKeyOwnedBy,
  mintDispensaryImageKey,
  parseDispensaryImageKey,
  type ImageExtension,
  type ImageKeyFamily,
} from './dispensary-image-keys.js';

export const UPLOADABLE_IMAGE_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/**
 * Lifetime of an upload ticket's presigned PUT. Short, because the URL can
 * be replayed until it lapses (see the module comment); long enough for a
 * MAX_IMAGE_BYTES upload on a slow connection.
 */
export const UPLOAD_TICKET_TTL_SEC = 120;

/**
 * An object written at most this long ago can only have come from a ticket
 * that is still (or was just) live, so it is not yet referenced by any row
 * other than through the bind in progress. Ticket TTL plus clock-skew slack
 * between R2 and the API host.
 */
const FRESH_UPLOAD_WINDOW_MS = (UPLOAD_TICKET_TTL_SEC + 60) * 1000;
export type UploadableImageContentType = (typeof UPLOADABLE_IMAGE_CONTENT_TYPES)[number];

// `Partial` so the lookup is typed `| undefined` and the runtime guard in
// createUploadTicket catches a content type that slipped past the DTO enum.
const CONTENT_TYPE_EXTENSIONS: Partial<Readonly<Record<string, ImageExtension>>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export interface ImageUploadTicket {
  readonly uploadUrl: string;
  readonly method: 'PUT';
  readonly headers: Record<string, string>;
  readonly objectKey: string;
  readonly expiresAt: string;
}

export interface BindImageKeysInput {
  readonly dispensaryId: string;
  /** Field name surfaced in the 422 details (`imageKeys`, `heroImageKey`, ...). */
  readonly field: string;
  readonly keys: readonly string[];
  readonly families: readonly ImageKeyFamily[];
  /** Keys already persisted on the row being edited; these are not re-checked. */
  readonly baseline?: readonly string[];
}

@Injectable()
export class UploadedImageKeysService {
  private readonly log = new Logger(UploadedImageKeysService.name);

  constructor(private readonly storage: R2Storage) {}

  async createUploadTicket(
    dispensaryId: string,
    family: ImageKeyFamily,
    body: {
      readonly contentType: UploadableImageContentType;
      readonly contentLength: number;
    },
  ): Promise<ImageUploadTicket> {
    const extension = CONTENT_TYPE_EXTENSIONS[body.contentType];
    if (extension === undefined) {
      throw new ValidationError('unsupported image content type', {
        contentType: body.contentType,
      });
    }
    const objectKey = mintDispensaryImageKey(dispensaryId, family, extension);
    const presigned = await this.storage.presignUpload({
      key: objectKey,
      contentType: body.contentType,
      contentLengthMax: MAX_IMAGE_BYTES,
      contentLength: body.contentLength,
      expiresInSec: UPLOAD_TICKET_TTL_SEC,
    });
    return {
      uploadUrl: presigned.url,
      method: presigned.method,
      // Spread to a fresh mutable record; the adapter returns a readonly view.
      headers: { ...presigned.headers },
      objectKey,
      expiresAt: presigned.expiresAt.toISOString(),
    };
  }

  async assertBindable(input: BindImageKeysInput): Promise<void> {
    const baseline = new Set(input.baseline ?? []);
    const fresh = [...new Set(input.keys.filter((key) => !baseline.has(key)))];
    if (fresh.length === 0) return;

    const foreign = fresh.filter(
      (key) => !isDispensaryImageKeyOwnedBy(input.dispensaryId, key, input.families),
    );
    if (foreign.length > 0) {
      throw new ValidationError(
        `${input.field} must reference objects uploaded under this dispensary`,
        { dispensaryId: input.dispensaryId, field: input.field, foreign },
      );
    }

    const heads = await Promise.all(
      fresh.map(async (key) => ({ key, head: await this.storage.headObject(key) })),
    );
    for (const { key, head } of heads) {
      await this.assertUploadedObjectAcceptable(input, key, head);
    }
  }

  private async assertUploadedObjectAcceptable(
    input: BindImageKeysInput,
    key: string,
    head: ObjectHead | null,
  ): Promise<void> {
    if (head === null) {
      throw new ValidationError(`${input.field} references an image that was never uploaded`, {
        dispensaryId: input.dispensaryId,
        field: input.field,
        key,
      });
    }
    const parsed = parseDispensaryImageKey(key);
    const expectedType = parsed === null ? null : EXTENSION_CONTENT_TYPES[parsed.extension];
    const oversized = head.contentLength > MAX_IMAGE_BYTES;
    const mistyped = head.contentType !== expectedType;
    if (!oversized && !mistyped) return;

    // Delete only an object fresh from a current ticket. An older object may
    // already be bound to another row (for example a legacy upload from
    // before Content-Type was signed, reused here on a second row); deleting
    // it would break that row's image, so it is refused but left in place.
    if (isFreshUpload(head)) await this.discard(key);
    throw new ValidationError(
      oversized
        ? `${input.field} references an image larger than ${MAX_IMAGE_BYTES} bytes`
        : `${input.field} references an object not stored as ${expectedType ?? 'a supported image type'}`,
      {
        dispensaryId: input.dispensaryId,
        field: input.field,
        key,
        contentLength: head.contentLength,
        contentType: head.contentType,
      },
    );
  }

  /**
   * Remove a rejected fresh upload so it can never be bound or served. A failed
   * delete is logged and does not mask the 422: the key is still refused, and
   * the object is unreachable through any persisted row.
   */
  private async discard(key: string): Promise<void> {
    try {
      await this.storage.deleteObject(key);
    } catch (err) {
      this.log.warn({ key, err }, 'failed to delete rejected image upload');
    }
  }
}

function isFreshUpload(head: ObjectHead): boolean {
  if (head.lastModified === null) return false;
  return Date.now() - head.lastModified.getTime() <= FRESH_UPLOAD_WINDOW_MS;
}
