/**
 * Test-harness installer for repository column protection (migration 0034).
 *
 * Uses fixed, obviously-fake key material so seeded fixtures decrypt across
 * test files in the same process, and defaults to the same bytes the API test
 * env (`apps/api/test/helpers/env-setup.ts`) feeds the EncryptionModule — so
 * a seed sealed by a harness and read back by a booted AppModule agree.
 * Never use these keys outside tests.
 */
import { installColumnProtection } from '../column-protection.js';
import { createDocumentHasherFromBase64 } from '../document-hash.js';
import { createEncryptionServiceFromBase64 } from '../encryption.js';

export const TEST_COLUMN_ENCRYPTION_KEY_BASE64 = Buffer.alloc(32, 1).toString('base64');
export const TEST_DOCUMENT_HASH_PEPPER_BASE64 = Buffer.alloc(32, 2).toString('base64');

export function installTestColumnProtection(
  keyBase64: string = TEST_COLUMN_ENCRYPTION_KEY_BASE64,
  pepperBase64: string = TEST_DOCUMENT_HASH_PEPPER_BASE64,
): void {
  installColumnProtection({
    encryption: createEncryptionServiceFromBase64(keyBase64),
    hasher: createDocumentHasherFromBase64(pepperBase64),
  });
}
