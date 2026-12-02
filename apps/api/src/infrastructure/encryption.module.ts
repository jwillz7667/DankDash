/**
 * Column-encryption infrastructure module.
 *
 * Exposes a single global EncryptionService instance built from the master
 * key in `COLUMN_ENCRYPTION_KEY_BASE64`. Marked `@Global()` so feature
 * modules (auth/mfa today, dispensary credentials in Phase 5) can inject the
 * `ENCRYPTION_SERVICE` token without re-declaring the provider.
 *
 * It also installs the process-wide repository column protection
 * (`installColumnProtection`, migration 0034 / audit M-17) so repositories
 * seal and open Restricted columns (DOB, Aeropay refs, bank name) with the
 * same key. The install happens inside the provider factory, which Nest runs
 * during module initialisation — before any controller can serve a request.
 *
 * The master key is loaded once at app init. Key rotation is a deploy event
 * (new key → backfill re-encrypts existing columns under the new key), not a
 * runtime concern.
 */
import {
  createDocumentHasherFromBase64,
  createEncryptionServiceFromBase64,
  installColumnProtection,
  type EncryptionService,
} from '@dankdash/db';
import { Global, Module, type FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const ENCRYPTION_SERVICE = Symbol.for('ENCRYPTION_SERVICE');

const encryptionProvider: FactoryProvider<EncryptionService> = {
  provide: ENCRYPTION_SERVICE,
  inject: [ConfigService],
  useFactory: (config: ConfigService): EncryptionService => {
    const encryption = createEncryptionServiceFromBase64(
      config.getOrThrow<string>('COLUMN_ENCRYPTION_KEY_BASE64'),
    );
    installColumnProtection({
      encryption,
      hasher: createDocumentHasherFromBase64(
        config.getOrThrow<string>('DOCUMENT_HASH_PEPPER_BASE64'),
      ),
    });
    return encryption;
  },
};

@Global()
@Module({
  providers: [encryptionProvider],
  exports: [ENCRYPTION_SERVICE],
})
export class EncryptionModule {}
