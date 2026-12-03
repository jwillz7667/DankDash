/**
 * Driver onboarding documents in the PRIVATE bucket (audit 2026-12-02 H-21).
 *
 *   POST /v1/driver/applications/document-uploads
 *     body { kind, contentType, contentLength } → { uploadUrl, key, expiresAt }
 *
 * The license, insurance and registration scans are Restricted (spec §8.1).
 * They upload straight from the phone to `R2_PRIVATE_BUCKET_NAME` with a
 * presigned PUT whose content type AND exact length are signed into the URL
 * (a different body size fails the signature), capped at 10 MiB. Keys are
 * minted server-side under `drivers/<userId>/documents/<kind>/` so one
 * applicant can never name another applicant's object.
 *
 * `verifyApplicationDocuments` is the other half: before the application
 * persists a key it must sit under the caller's own prefix and kind, exist
 * in the private bucket, fit the size cap and carry an allowed type that
 * matches what the client declared, and the application must carry all
 * three kinds. Anything else is 422
 * DRIVER_DOCUMENT_INVALID. With no private bucket configured both halves
 * fail closed (503): there is no fallback to the public bucket.
 */
import { newId } from '@dankdash/db';
import { type R2Storage } from '@dankdash/storage';
import { DriverError, FeatureDisabledError } from '@dankdash/types';
import type {
  ApplicationDocumentKind,
  DocumentUploadKind,
  DocumentUploadRequest,
  DocumentUploadResponse,
} from './dto/index.js';

/** 10 MiB: a phone photo or a scanned PDF of one card is well under this. */
export const DRIVER_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

const UPLOAD_URL_TTL_SEC = 300;

const EXTENSION_BY_TYPE: Readonly<Record<DocumentUploadRequest['contentType'], string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'application/pdf': 'pdf',
};

/** Application document kinds (iOS slot names) → upload kinds (key segment). */
export const UPLOAD_KIND_BY_APPLICATION_KIND: Readonly<
  Record<ApplicationDocumentKind, DocumentUploadKind>
> = {
  drivers_license: 'license',
  vehicle_insurance: 'insurance',
  vehicle_registration: 'registration',
};

export function documentPrefix(userId: string): string {
  return `drivers/${userId}/documents/`;
}

export interface VerifiedDocumentKeys {
  readonly licenseDocKey?: string;
  readonly insuranceDocKey?: string;
  readonly registrationDocKey?: string;
}

/** Every application must carry one of each (audit H-21). */
export const REQUIRED_DOCUMENT_KINDS: readonly ApplicationDocumentKind[] = [
  'drivers_license',
  'vehicle_insurance',
  'vehicle_registration',
];

const COLUMN_BY_KIND: Readonly<Record<ApplicationDocumentKind, keyof VerifiedDocumentKeys>> = {
  drivers_license: 'licenseDocKey',
  vehicle_insurance: 'insuranceDocKey',
  vehicle_registration: 'registrationDocKey',
};

export class DriverDocumentsService {
  constructor(private readonly storage: R2Storage | null) {}

  async presignUpload(
    userId: string,
    body: DocumentUploadRequest,
    now: Date = new Date(),
  ): Promise<DocumentUploadResponse> {
    const storage = this.requireStorage();
    const key = `${documentPrefix(userId)}${body.kind}/${newId()}.${EXTENSION_BY_TYPE[body.contentType]}`;
    const presigned = await storage.presignUpload({
      key,
      contentType: body.contentType,
      contentLengthMax: DRIVER_DOCUMENT_MAX_BYTES,
      contentLength: body.contentLength,
      expiresInSec: UPLOAD_URL_TTL_SEC,
    });
    return {
      uploadUrl: presigned.url,
      key,
      expiresAt: new Date(now.getTime() + UPLOAD_URL_TTL_SEC * 1000).toISOString(),
    };
  }

  /**
   * Verify every application document and return the keys to persist, by
   * column. Throws DRIVER_DOCUMENT_INVALID on the first bad entry.
   *
   * All three kinds are required (audit H-21): an application without the
   * license, insurance and registration scans cannot be reviewed. The
   * shipped iOS upload flow always sends all three. Cheap checks run first
   * (duplicate kind, key ownership, a missing kind), then one HEAD per key.
   */
  async verifyApplicationDocuments(
    userId: string,
    documents: readonly {
      readonly kind: ApplicationDocumentKind;
      readonly storageKey: string;
      readonly mimeType: string;
    }[],
  ): Promise<VerifiedDocumentKeys> {
    const storage = this.requireStorage();
    const seen = new Set<ApplicationDocumentKind>();
    for (const doc of documents) {
      if (seen.has(doc.kind)) {
        throw invalid(doc.kind, 'duplicate_kind');
      }
      seen.add(doc.kind);

      const expectedPrefix = `${documentPrefix(userId)}${UPLOAD_KIND_BY_APPLICATION_KIND[doc.kind]}/`;
      if (!doc.storageKey.startsWith(expectedPrefix) || doc.storageKey.includes('..')) {
        throw invalid(doc.kind, 'foreign_key');
      }
    }
    for (const kind of REQUIRED_DOCUMENT_KINDS) {
      if (!seen.has(kind)) {
        throw invalid(kind, 'missing_kind');
      }
    }

    const verified: { -readonly [K in keyof VerifiedDocumentKeys]: VerifiedDocumentKeys[K] } = {};
    for (const doc of documents) {
      const head = await storage.headObject(doc.storageKey);
      if (head === null) {
        throw invalid(doc.kind, 'not_uploaded');
      }
      // headObject fails closed on a HEAD without a size, so it is always known.
      if (head.contentLength <= 0 || head.contentLength > DRIVER_DOCUMENT_MAX_BYTES) {
        throw invalid(doc.kind, 'size');
      }
      if (
        head.contentType === null ||
        !(head.contentType in EXTENSION_BY_TYPE) ||
        head.contentType !== doc.mimeType
      ) {
        throw invalid(doc.kind, 'content_type');
      }
      verified[COLUMN_BY_KIND[doc.kind]] = doc.storageKey;
    }
    return verified;
  }

  private requireStorage(): R2Storage {
    if (this.storage === null) {
      throw new FeatureDisabledError('driver-document-uploads', {
        reason: 'R2_PRIVATE_BUCKET_NAME is not configured',
      });
    }
    return this.storage;
  }
}

function invalid(kind: ApplicationDocumentKind, reason: string): DriverError {
  return new DriverError('DRIVER_DOCUMENT_INVALID', 'a driver document failed verification', {
    kind,
    reason,
  });
}
