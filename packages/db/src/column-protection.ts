/**
 * Transparent column protection for Restricted repository fields (spec §8.1,
 * audit M-17).
 *
 * Restricted values (DOB, Aeropay bank/account refs, bank name, ID-document
 * DOB) live in `*_enc bytea` columns written with the envelope cipher in
 * ./encryption.ts. Repositories encrypt on write and decrypt on read, so the
 * public row types (`User.dateOfBirth`, `PaymentMethod.aeropayPaymentMethodRef`
 * ...) keep their plaintext shape and no caller handles ciphertext.
 *
 * Installation: the cipher and the blind-index hasher are process-wide
 * configuration (one master key per deployment), and repositories are
 * constructed in many places — often per transaction (`new XRepo(tx)`) — so
 * threading the cipher through every constructor would couple every module
 * factory to key material. Instead each process installs them once at boot:
 *   - apps/api   — EncryptionModule factory
 *   - apps/workers — main()
 *   - seed CLI / backfill CLI / test harnesses
 * A repository that touches a protected field before installation throws
 * `EncryptionError('ENCRYPTION_CONFIG_INVALID')` — it fails closed and never
 * falls back to writing plaintext.
 *
 * Transition (until the plaintext columns are dropped, see
 * docs/runbooks/restricted-column-encryption.md):
 *   - writes set the `_enc` column and NULL the legacy plaintext column;
 *   - reads return the legacy plaintext column whenever it is non-null and
 *     decrypt `_enc` otherwise. New code never leaves plaintext behind, so a
 *     non-null plaintext column means either a row the backfill has not
 *     reached or a write from an old-version instance during a rolling
 *     deploy (which updates plaintext and leaves a stale `_enc`). In both
 *     cases plaintext is the newer value. This is the same precedence the
 *     backfill (./encrypt-restricted.ts) applies.
 */
import { EncryptionError, ValidationError } from '@dankdash/types';
import { type DocumentHasher } from './document-hash.js';
import { type EncryptionService } from './encryption.js';

export interface ColumnProtection {
  readonly encryption: EncryptionService;
  /** Keyed blind index for protected columns that need equality lookup. */
  readonly hasher: DocumentHasher;
}

let installed: ColumnProtection | null = null;

/** Install the process-wide cipher. Idempotent for the same instance. */
export function installColumnProtection(protection: ColumnProtection): void {
  installed = protection;
}

/** Test seam: forget the installed cipher (asserts fail-closed paths). */
export function uninstallColumnProtection(): void {
  installed = null;
}

export function isColumnProtectionInstalled(): boolean {
  return installed !== null;
}

export function columnProtection(): ColumnProtection {
  if (installed === null) {
    throw new EncryptionError(
      'ENCRYPTION_CONFIG_INVALID',
      'Column protection is not installed; call installColumnProtection() at process boot before touching Restricted columns',
    );
  }
  return installed;
}

/**
 * Encrypt a nullable plaintext for an `_enc` column. `undefined` means "not
 * part of this write" and is passed through so partial updates do not touch
 * the column.
 */
export function sealColumn(
  value: string | null | undefined,
  context: string,
): Uint8Array | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return columnProtection().encryption.encryptString(value, context);
}

/**
 * Read a protected value. A non-null legacy plaintext wins: after 0034 only
 * an old-version instance (or a pre-backfill row) can hold plaintext, so it
 * is never older than the sealed sibling, and preferring `_enc` would serve a
 * stale bank ref / DOB until the backfill runs. Otherwise decrypt `_enc`.
 * Decryption failure throws — a tampered or mis-keyed value must never
 * silently read as null.
 */
export function openColumn(
  sealed: Uint8Array | null,
  legacyPlaintext: string | null,
  context: string,
): string | null {
  if (legacyPlaintext !== null) return legacyPlaintext;
  if (sealed !== null) return columnProtection().encryption.decryptString(sealed, context);
  return null;
}

/** Keyed equality-lookup hash for a protected value. */
export function blindIndex(value: string, context: string): Uint8Array {
  return columnProtection().hasher.hash(value, context);
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * `users_dob_realistic` / `date` typing used to be enforced by Postgres on
 * the plaintext column. Ciphertext is opaque to the DB, so the repository
 * enforces the same shape (calendar-valid YYYY-MM-DD, after 1900-01-01)
 * before sealing.
 */
export function assertIsoDateForSealing(value: string | null | undefined, field: string): void {
  if (value === null || value === undefined) return;
  const match = ISO_DATE.exec(value);
  const valid =
    match !== null &&
    (() => {
      const [, y, m, d] = match;
      const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
      return (
        date.getUTCFullYear() === Number(y) &&
        date.getUTCMonth() === Number(m) - 1 &&
        date.getUTCDate() === Number(d) &&
        value > '1900-01-01'
      );
    })();
  if (!valid) {
    throw new ValidationError(`${field} must be a calendar date (YYYY-MM-DD) after 1900-01-01`, {
      field,
    });
  }
}
