/**
 * Storage module — owns the `R2Storage` adapters the API uses to mint
 * presigned uploads and (eventually) presigned downloads for restricted
 * assets.
 *
 * Like the Veriff client, the I/O surface lives here, together with the
 * vendor image key layout (`dispensary-image-keys.ts`) and the mint/bind
 * gate every vendor image surface shares (`UploadedImageKeysService`), so the
 * listing, product and brand uploaders cannot drift apart. Centralizing the adapter keeps credential plumbing
 * in one place and lets a future provider swap touch one module.
 *
 * `R2_PUBLIC_BASE_URL` is optional in the validated env (a bucket may be
 * presign-only). We attach it only when present so we never assign
 * `undefined` into the readonly optional slot under `exactOptionalPropertyTypes`.
 *
 * `PRIVATE_R2_STORAGE` is a second adapter on `R2_PRIVATE_BUCKET_NAME` for
 * Restricted objects (driver ID / insurance / registration scans, audit
 * H-21). It never gets a public base URL. It is `null` when the bucket is not
 * configured, and callers fail closed on `null` (503) rather than falling
 * back to the public bucket. Configuring it to the same name as the public
 * bucket is refused at boot.
 */
import { R2Storage, type R2Config } from '@dankdash/storage';
import { ConfigError } from '@dankdash/types';
import { Module, type FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UploadedImageKeysService } from './uploaded-image-keys.service.js';

export const PRIVATE_R2_STORAGE = Symbol.for('PRIVATE_R2_STORAGE');

function credentials(config: ConfigService): Omit<R2Config, 'bucket' | 'publicBaseUrl'> {
  return {
    accountId: config.getOrThrow<string>('R2_ACCOUNT_ID'),
    accessKeyId: config.getOrThrow<string>('R2_ACCESS_KEY_ID'),
    secretAccessKey: config.getOrThrow<string>('R2_SECRET_ACCESS_KEY'),
  };
}

const r2StorageProvider: FactoryProvider<R2Storage> = {
  provide: R2Storage,
  inject: [ConfigService],
  useFactory: (config: ConfigService): R2Storage => {
    const cfg: { -readonly [K in keyof R2Config]: R2Config[K] } = {
      ...credentials(config),
      bucket: config.getOrThrow<string>('R2_BUCKET_NAME'),
    };
    const publicBaseUrl = config.get<string>('R2_PUBLIC_BASE_URL');
    if (publicBaseUrl !== undefined) cfg.publicBaseUrl = publicBaseUrl;
    return new R2Storage(cfg);
  },
};

const privateR2StorageProvider: FactoryProvider<R2Storage | null> = {
  provide: PRIVATE_R2_STORAGE,
  inject: [ConfigService],
  useFactory: (config: ConfigService): R2Storage | null => {
    const bucket = config.get<string>('R2_PRIVATE_BUCKET_NAME');
    if (bucket === undefined) return null;
    if (bucket === config.getOrThrow<string>('R2_BUCKET_NAME')) {
      throw new ConfigError(
        'CONFIG_INVALID',
        'R2_PRIVATE_BUCKET_NAME must not be the public R2_BUCKET_NAME',
        { bucket },
      );
    }
    return new R2Storage({ ...credentials(config), bucket });
  },
};

@Module({
  providers: [r2StorageProvider, privateR2StorageProvider, UploadedImageKeysService],
  exports: [R2Storage, PRIVATE_R2_STORAGE, UploadedImageKeysService],
})
export class StorageModule {}
