/**
 * In-memory stand-in for the R2 operations UploadedImageKeysService uses
 * (presign, HEAD, delete). Unit and integration tests construct the real
 * service over this store, so key-shape and uploaded-object checks run exactly
 * as in production without a network. `put` simulates a completed browser
 * upload.
 */
import type {
  ObjectHead,
  PresignedUpload,
  PresignUploadOptions,
  R2Storage,
} from '@dankdash/storage';

export class InMemoryImageStore {
  readonly objects = new Map<string, ObjectHead>();
  readonly presignCalls: PresignUploadOptions[] = [];
  readonly deleted: string[] = [];

  constructor(private readonly expiresAt: Date = new Date('2026-06-07T12:05:00.000Z')) {}

  /**
   * Record an uploaded object, as if the browser PUT had succeeded. Written
   * now unless `lastModified` says otherwise (a legacy object).
   */
  put(
    key: string,
    contentLength: number,
    contentType: string | null,
    lastModified: Date | null = new Date(),
  ): void {
    this.objects.set(key, { contentLength, contentType, lastModified });
  }

  presignUpload(opts: PresignUploadOptions): Promise<PresignedUpload> {
    this.presignCalls.push(opts);
    return Promise.resolve({
      url: `https://account.r2.cloudflarestorage.com/dankdash/${opts.key}?X-Amz-Signature=test`,
      method: 'PUT' as const,
      headers: Object.freeze({ 'Content-Type': opts.contentType }),
      expiresAt: this.expiresAt,
    });
  }

  headObject(key: string): Promise<ObjectHead | null> {
    return Promise.resolve(this.objects.get(key) ?? null);
  }

  deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
    this.deleted.push(key);
    return Promise.resolve();
  }

  /** Typed view for constructors that take the concrete adapter. */
  asR2Storage(): R2Storage {
    return this as unknown as R2Storage;
  }
}
