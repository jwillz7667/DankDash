/**
 * Cloudflare R2 (S3-compatible) object-storage adapter.
 *
 * Why a wrapper rather than handing `S3Client` around the codebase:
 *   - Centralizes endpoint and credential plumbing so consumers never need to
 *     know about `region: 'auto'` or the R2 endpoint shape.
 *   - Forces consistent error mapping: every upstream failure becomes
 *     `ExternalServiceError` (rendered as 502 by the API filter) — an
 *     unwrapped AWS SDK error must never reach the client.
 *   - Keeps the AWS SDK off the public type surface of consumer packages so
 *     swapping providers (or upgrading the SDK) is a one-package change.
 *
 * Two presign variants are exposed:
 *   - `presignUpload` builds a presigned PUT URL for browser/mobile direct
 *     uploads. The client issues a single `PUT` with the file as the raw body
 *     and the signed `Content-Type` header. Cloudflare R2 does NOT implement
 *     S3 presigned POST (it returns `501 NotImplemented` — "Presigned post
 *     requests are not yet implemented"), so presigned PUT is the only
 *     browser-direct upload mechanism R2 supports. The content type is listed
 *     in `X-Amz-SignedHeaders` so the client cannot store a different type
 *     than it declared. A presigned PUT cannot carry a `content-length-range`
 *     policy the way a POST policy can, so the size ceiling is enforced in two
 *     server-side layers: when the caller declares the exact byte length it
 *     is signed too (`content-length` in `X-Amz-SignedHeaders`, so R2 rejects
 *     a body of any other size), and the binding step verifies the stored
 *     object's size with {@link R2Storage.headObject} before persisting the
 *     key (audit L-16).
 *   - `presignDownload` builds a presigned GET URL for restricted assets
 *     (COAs visible only to vendors/admins, ID scans visible only to
 *     compliance officers).
 *
 * Public assets (product images, dispensary logos) use `getPublicUrl` against
 * a configured `R2_PUBLIC_BASE_URL` (a Cloudflare custom domain or pub-*.r2.dev
 * URL). Buckets without a configured public URL throw `ConfigError` to fail
 * fast — there is no fallback to presigned URLs because that would silently
 * leak rate limits and cache misses.
 *
 * Key validation is intentional: empty strings and leading slashes are
 * caller bugs (typically string concatenation gone wrong) that would
 * otherwise produce silently-bad object names. Reject them at the boundary.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type HeadObjectCommandOutput,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ConfigError, ExternalServiceError, ValidationError } from '@dankdash/types';
import type { Readable } from 'node:stream';

/**
 * Configuration for a single R2 bucket.
 *
 * `accountId` is the Cloudflare account ID; the R2 endpoint is derived as
 * `https://<accountId>.r2.cloudflarestorage.com`.
 *
 * `publicBaseUrl` is optional — set it when the bucket is served via a
 * public domain. Restricted asset buckets (COAs, ID scans) omit it and
 * are only accessed via presigned downloads.
 */
export interface R2Config {
  readonly accountId: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  readonly publicBaseUrl?: string;
}

/**
 * Result of {@link R2Storage.presignUpload}. The client issues a single
 * `PUT` to `url` with the file as the raw request body and every entry in
 * `headers` set verbatim (at minimum `Content-Type`, which is part of the
 * signature — omitting or changing it yields a 403 SignatureDoesNotMatch).
 *
 * `expiresAt` is the wall-clock time at which the signed URL stops being
 * accepted by R2; surface it to the client so the UI can re-request a fresh
 * URL before it lapses.
 */
export interface PresignedUpload {
  readonly url: string;
  readonly method: 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Date;
}

/** Metadata from a HEAD on a stored object. */
export interface ObjectHead {
  /** Stored object size in bytes. */
  readonly contentLength: number;
  /** Stored `Content-Type`, or null when R2 reports none. */
  readonly contentType: string | null;
  /** When the object was last written, or null when R2 reports none. */
  readonly lastModified: Date | null;
}

export interface PresignUploadOptions {
  /** Object key (no leading slash, non-empty). */
  readonly key: string;
  /** Required Content-Type the upload must declare; signed into the URL. */
  readonly contentType: string;
  /**
   * Maximum allowed upload size in bytes. A declared {@link contentLength}
   * above it is rejected before anything is signed. A presigned PUT cannot
   * carry a `content-length-range` policy, so callers that bind the uploaded
   * key later must also verify the stored size with
   * {@link R2Storage.headObject}.
   */
  readonly contentLengthMax: number;
  /**
   * Exact byte length the client will PUT. When present it is signed into the
   * URL (`content-length` joins `X-Amz-SignedHeaders`), so R2 rejects a body
   * of any other size with 403. Browsers set `Content-Length` from the body
   * themselves, so it is not echoed in {@link PresignedUpload.headers}.
   */
  readonly contentLength?: number;
  /** Lifetime of the presigned URL. Defaults to 300 (5 minutes). */
  readonly expiresInSec?: number;
}

const DEFAULT_PRESIGN_TTL_SEC = 300;
const SERVICE_NAME = 'cloudflare-r2';

export class R2Storage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicBaseUrl: string | null;

  constructor(config: R2Config) {
    this.client = new S3Client({
      region: 'auto',
      endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
      // R2 supports both virtual-hosted and path-style; pin path-style for
      // deterministic URLs and to avoid DNS-resolution issues with buckets
      // that contain characters not permitted in subdomains.
      forcePathStyle: true,
      // SDK >= 3.729 defaults to WHEN_SUPPORTED, which makes the presigner
      // hoist a CRC32 of the (empty) presign-time body into the URL
      // (`x-amz-checksum-crc32=AAAAAA==`). A browser PUT of a real file then
      // fails the checksum. Checksums stay opt-in for the operations that
      // require them.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
    this.bucket = config.bucket;
    this.publicBaseUrl =
      config.publicBaseUrl !== undefined ? config.publicBaseUrl.replace(/\/+$/, '') : null;
  }

  async presignUpload(opts: PresignUploadOptions): Promise<PresignedUpload> {
    this.assertKey(opts.key);
    if (!Number.isFinite(opts.contentLengthMax) || opts.contentLengthMax <= 0) {
      throw new ValidationError('contentLengthMax must be a positive number', {
        contentLengthMax: opts.contentLengthMax,
      });
    }
    if (opts.contentLength !== undefined) {
      if (!Number.isSafeInteger(opts.contentLength) || opts.contentLength <= 0) {
        throw new ValidationError('contentLength must be a positive integer', {
          contentLength: opts.contentLength,
        });
      }
      if (opts.contentLength > opts.contentLengthMax) {
        throw new ValidationError('contentLength exceeds the upload size limit', {
          contentLength: opts.contentLength,
          contentLengthMax: opts.contentLengthMax,
        });
      }
    }
    const expiresInSec = opts.expiresInSec ?? DEFAULT_PRESIGN_TTL_SEC;
    const expiresAt = new Date(Date.now() + expiresInSec * 1000);

    try {
      // Presigned PUT — the only browser-direct upload R2 supports. The
      // presigner hoists unsigned headers out of the signature by default, so
      // content-type (and content-length when declared) are named explicitly
      // in `signableHeaders`: the client must PUT with exactly these values or
      // R2 rejects with 403 SignatureDoesNotMatch.
      const signableHeaders = new Set<string>(['content-type']);
      if (opts.contentLength !== undefined) signableHeaders.add('content-length');
      const url = await getSignedUrl(
        this.client,
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: opts.key,
          ContentType: opts.contentType,
          ...(opts.contentLength !== undefined ? { ContentLength: opts.contentLength } : {}),
        }),
        { expiresIn: expiresInSec, signableHeaders },
      );
      return {
        url,
        method: 'PUT',
        headers: { 'Content-Type': opts.contentType },
        expiresAt,
      };
    } catch (cause) {
      throw new ExternalServiceError(
        SERVICE_NAME,
        'failed to create presigned upload',
        { key: opts.key },
        cause,
      );
    }
  }

  /**
   * Sets the bucket CORS policy so browsers may issue the presigned PUT from
   * the given web origins. Required for direct-to-R2 uploads: without a
   * matching CORS rule the browser's preflight is rejected (403, no
   * `Access-Control-Allow-*`) before the PUT is ever sent — the signature
   * being valid is irrelevant. This is idempotent: it replaces the bucket's
   * CORS configuration wholesale each call.
   *
   * `allowedOrigins` are exact web origins (scheme + host [+ port]) — R2 does
   * not honor wildcard-subdomain matching, so list each origin explicitly.
   */
  async putBucketCors(allowedOrigins: readonly string[]): Promise<void> {
    if (allowedOrigins.length === 0) {
      throw new ValidationError('allowedOrigins must be a non-empty list');
    }
    try {
      await this.client.send(
        new PutBucketCorsCommand({
          Bucket: this.bucket,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: [...allowedOrigins],
                // PUT for presigned uploads; GET/HEAD so a browser can read
                // back an object it just uploaded (e.g. a preview fetch).
                AllowedMethods: ['PUT', 'GET', 'HEAD'],
                // Content-Type is signed into the PUT and must be allowed
                // through the preflight; '*' also covers the `x-amz-*` headers
                // the SDK may attach.
                AllowedHeaders: ['*'],
                ExposeHeaders: ['ETag'],
                MaxAgeSeconds: 3600,
              },
            ],
          },
        }),
      );
    } catch (cause) {
      throw new ExternalServiceError(
        SERVICE_NAME,
        'failed to set bucket CORS configuration',
        { bucket: this.bucket },
        cause,
      );
    }
  }

  async presignDownload(key: string, expiresInSec?: number): Promise<string> {
    this.assertKey(key);
    const ttl = expiresInSec ?? DEFAULT_PRESIGN_TTL_SEC;
    try {
      return await getSignedUrl(
        this.client,
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        { expiresIn: ttl },
      );
    } catch (cause) {
      throw new ExternalServiceError(
        SERVICE_NAME,
        'failed to create presigned download URL',
        { key },
        cause,
      );
    }
  }

  getPublicUrl(key: string): string {
    this.assertKey(key);
    if (this.publicBaseUrl === null) {
      throw new ConfigError(
        'CONFIG_MISSING',
        'R2_PUBLIC_BASE_URL is not configured — this bucket has no public URL',
        { bucket: this.bucket },
      );
    }
    return `${this.publicBaseUrl}/${key}`;
  }

  /**
   * Server-side single-shot upload for in-memory bodies (≤5MB-ish). Use
   * {@link putObjectStream} for larger payloads — multipart streaming
   * avoids the heap pressure of buffering the whole object.
   *
   * `contentType` is optional but recommended: it ends up in the object
   * metadata and influences downstream consumers (browser sniffing,
   * analytics crawlers that filter by Content-Type, etc.).
   */
  async putObject(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType?: string,
  ): Promise<void> {
    this.assertKey(key);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    } catch (cause) {
      throw new ExternalServiceError(SERVICE_NAME, 'failed to put object', { key }, cause);
    }
  }

  /**
   * Server-side streamed upload. Wraps `@aws-sdk/lib-storage` `Upload`
   * which transparently performs multipart uploads of 5MB chunks with
   * up to 4 in-flight at once — that's the right shape for archives
   * we'd otherwise have to buffer (week-long location partitions land
   * around 150–300MB Parquet).
   *
   * Caller passes a node Readable; this method drives it to completion
   * and resolves once R2 has acknowledged every part. Errors during the
   * upload (network, 5xx) propagate as `ExternalServiceError`.
   */
  async putObjectStream(key: string, body: Readable, contentType?: string): Promise<void> {
    this.assertKey(key);
    try {
      const upload = new Upload({
        client: this.client,
        params: {
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        },
      });
      await upload.done();
    } catch (cause) {
      throw new ExternalServiceError(SERVICE_NAME, 'failed to stream object to R2', { key }, cause);
    }
  }

  async deleteObject(key: string): Promise<void> {
    this.assertKey(key);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (cause) {
      throw new ExternalServiceError(SERVICE_NAME, 'failed to delete object', { key }, cause);
    }
  }

  /**
   * HEAD a stored object. Returns its size, content type and last-modified
   * time, or null when the object does not exist. Binding paths use this to
   * verify an uploaded object before persisting its key (size ceiling,
   * existence, whether it is a fresh upload).
   */
  async headObject(key: string): Promise<ObjectHead | null> {
    this.assertKey(key);
    let out: HeadObjectCommandOutput;
    try {
      out = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw new ExternalServiceError(SERVICE_NAME, 'failed to head object', { key }, err);
    }
    // Fail closed: a HEAD without a size cannot prove the object fits the
    // ceiling, so it is treated as an upstream fault rather than "small".
    if (out.ContentLength === undefined) {
      throw new ExternalServiceError(SERVICE_NAME, 'HeadObject returned no ContentLength', {
        key,
      });
    }
    return {
      contentLength: out.ContentLength,
      contentType: out.ContentType ?? null,
      lastModified: out.LastModified ?? null,
    };
  }

  async objectExists(key: string): Promise<boolean> {
    this.assertKey(key);
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (err) {
      if (isNotFoundError(err)) return false;
      throw new ExternalServiceError(
        SERVICE_NAME,
        'failed to check object existence',
        { key },
        err,
      );
    }
  }

  private assertKey(key: string): void {
    if (key.length === 0) {
      throw new ValidationError('object key must be a non-empty string');
    }
    if (key.startsWith('/')) {
      throw new ValidationError('object key must not start with a slash', { key });
    }
  }
}

function isNotFoundError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404;
}
