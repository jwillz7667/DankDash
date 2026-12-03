import { RepositoryError } from '@dankdash/types';
import { and, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { assertIsoDateForSealing, openColumn, sealColumn } from '../column-protection.js';
import { ENCRYPTION_CONTEXT } from '../encryption.js';
import { type GeoPoint } from '../schema/custom-types.js';
import { type UserRole } from '../schema/enums.js';
import { parsePoint, pointToSql } from '../schema/geo.js';
import {
  passwordResetTokens,
  sessions,
  type NewPasswordResetToken,
  type NewSession,
  type NewUser,
  type NewUserAddress,
  type NewUserIdDocument,
  type PasswordResetToken,
  type Session,
  type User,
  type UserDbInsert,
  type UserDbRow,
  type UserAddress,
  type UserIdDocument,
  userAddresses,
  userIdDocuments,
  users,
} from '../schema/identity.js';
import { BaseRepository, newId } from './base.js';

export interface CreateUserAddressInput extends Omit<NewUserAddress, 'location'> {
  readonly location: GeoPoint;
}

/**
 * Fields that PATCH /v1/addresses/:id is permitted to mutate. `isDefault` is
 * intentionally excluded — flipping the singleton requires the atomic
 * `setDefault` transaction so two rows can never race to both be default.
 * System-managed fields (`isValidated`, `validatedAt`, `deletedAt`, `userId`,
 * `id`, timestamps) are excluded so callers cannot forge them through the
 * patch surface.
 */
export type UpdateUserAddressPatch = Partial<{
  readonly label: NewUserAddress['label'];
  readonly line1: NewUserAddress['line1'];
  readonly line2: NewUserAddress['line2'];
  readonly city: NewUserAddress['city'];
  readonly region: NewUserAddress['region'];
  readonly postalCode: NewUserAddress['postalCode'];
  readonly country: NewUserAddress['country'];
  readonly location: GeoPoint;
  readonly deliveryInstructions: NewUserAddress['deliveryInstructions'];
}>;

/**
 * The address fields a server-side geocode was computed from. A verified
 * update is applied only while the row still holds exactly these values, so
 * a concurrent edit that changed one of them cannot be combined with this
 * one into an address that was never geocoded.
 */
export interface GeocodedAddressFields {
  readonly line1: string;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly country: string;
}

/** Stamp for an update whose merged address the API has just geocoded. */
export interface AddressVerificationStamp {
  readonly validatedAt: Date;
  /** The pre-update row values the geocoded (merged) address was built on. */
  readonly ifUnchanged: GeocodedAddressFields;
}

interface UserAddressRow extends Omit<UserAddress, 'location'> {
  readonly location: string;
}

/**
 * Non-verifiable sentinel written over `password_hash` during account
 * deletion. It is intentionally NOT a valid argon2id PHC string, so any
 * accidental `verify()` against it fails closed. `deleted_at` already blocks
 * login in `auth.service` (the deleted-user check runs before the password
 * verify), so this is pure defense-in-depth: a future DB leak cannot expose
 * the original credential hash for offline cracking.
 */
const ANONYMIZED_PASSWORD_HASH = 'account-deleted:no-login';

/** RFC 6761 reserved, guaranteed-non-routable domain for tombstoned emails. */
const ANONYMIZED_EMAIL_DOMAIN = 'deleted.invalid';

/** Written over `user_addresses.line1` (NOT NULL) on account deletion. */
export const ANONYMIZED_ADDRESS_LINE = '[deleted]';
/** Null island — written over `user_addresses.location` (NOT NULL) on deletion. */
const ANONYMIZED_LOCATION: GeoPoint = { type: 'Point', coordinates: [0, 0] };

const ADDRESS_LOCATION_SQL = sql<string>`ST_AsGeoJSON(${userAddresses.location})`;

function inflateAddress(row: UserAddressRow): UserAddress {
  return { ...row, location: parsePoint(row.location) };
}

/**
 * Decrypt the sealed DOB onto the public `dateOfBirth` field (legacy
 * plaintext is the fallback for rows the backfill has not reached) and drop
 * the ciphertext from the returned object.
 */
function toPublicUser(row: UserDbRow): User {
  const { dateOfBirthEnc, ...rest } = row;
  return {
    ...rest,
    dateOfBirth: openColumn(
      dateOfBirthEnc,
      rest.dateOfBirth,
      ENCRYPTION_CONTEXT.USER_DATE_OF_BIRTH,
    ),
  };
}

/**
 * Map a public write onto the sealed columns: a `dateOfBirth` present in the
 * write (including `null`) is sealed into `date_of_birth_enc` and the legacy
 * plaintext column is cleared in the same statement. Absent (`undefined`)
 * leaves both columns untouched.
 */
function sealUserWrite<T extends { readonly dateOfBirth?: string | null | undefined }>(
  input: T,
): Omit<T, 'dateOfBirth'> & Pick<UserDbInsert, 'dateOfBirth' | 'dateOfBirthEnc'> {
  const { dateOfBirth, ...rest } = input;
  if (dateOfBirth === undefined) return rest;
  assertIsoDateForSealing(dateOfBirth, 'dateOfBirth');
  return {
    ...rest,
    dateOfBirth: null,
    dateOfBirthEnc: sealColumn(dateOfBirth, ENCRYPTION_CONTEXT.USER_DATE_OF_BIRTH) ?? null,
  };
}

export class UsersRepository extends BaseRepository {
  async findById(id: string): Promise<User | null> {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    return row === undefined ? null : toPublicUser(row);
  }

  /**
   * Active, non-deleted users holding any of `roles`. Used to address
   * platform-admin escalations (Metrc failures) without a hardcoded list.
   */
  async listActiveByRoles(roles: readonly UserRole[]): Promise<readonly User[]> {
    if (roles.length === 0) return [];
    const rows = await this.db
      .select()
      .from(users)
      .where(
        and(inArray(users.role, [...roles]), eq(users.status, 'active'), isNull(users.deletedAt)),
      );
    return rows.map(toPublicUser);
  }

  async findByEmail(email: string): Promise<User | null> {
    const [row] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    return row === undefined ? null : toPublicUser(row);
  }

  async findByPhone(phone: string): Promise<User | null> {
    const [row] = await this.db.select().from(users).where(eq(users.phone, phone)).limit(1);
    return row === undefined ? null : toPublicUser(row);
  }

  async create(input: Omit<NewUser, 'id'> & { readonly id?: string }): Promise<User> {
    const [row] = await this.db
      .insert(users)
      .values({ ...sealUserWrite(input), id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('users insert returned no row');
    return toPublicUser(row);
  }

  async update(
    id: string,
    patch: Partial<Omit<NewUser, 'id' | 'createdAt'>>,
  ): Promise<User | null> {
    const [row] = await this.db
      .update(users)
      .set({ ...sealUserWrite(patch), updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning();
    return row === undefined ? null : toPublicUser(row);
  }

  /**
   * Applies a completed KYC verification in ONE statement (L-4).
   *
   *   - Only matches when `kyc_provider_ref` equals the inquiry being
   *     reported, so a stale or foreign inquiry cannot verify the account.
   *   - Stamps kyc_verified_at / kyc_provider and the provider-verified date
   *     of birth together, so the DOB and the verification can never be
   *     half-applied (compliance F13).
   *   - Moves `pending_kyc` to `active` and leaves every other status alone:
   *     completing KYC must never un-suspend or un-ban an account.
   *
   * Returns the updated row, or null when no live row has that inquiry ref.
   */
  async markKycVerified(
    id: string,
    input: {
      readonly provider: string;
      readonly providerRef: string;
      readonly dateOfBirth: string;
      readonly at?: Date;
    },
  ): Promise<User | null> {
    const at = input.at ?? new Date();
    const [row] = await this.db
      .update(users)
      .set({
        kycVerifiedAt: at,
        kycProvider: input.provider,
        // Restricted (M-17): sealed into date_of_birth_enc, plaintext cleared.
        ...sealUserWrite({ dateOfBirth: input.dateOfBirth }),
        status: sql`CASE WHEN ${users.status} = 'pending_kyc' THEN 'active'::user_status ELSE ${users.status} END`,
        updatedAt: at,
      })
      .where(
        and(eq(users.id, id), eq(users.kycProviderRef, input.providerRef), isNull(users.deletedAt)),
      )
      .returning();
    return row === undefined ? null : toPublicUser(row);
  }

  /**
   * Stores a freshly generated (encrypted) TOTP secret as the pending
   * enrollment. Refuses (returns null) when MFA is already enabled, so a
   * second setup can never stage a secret over an active one.
   */
  async setPendingMfaSecret(
    id: string,
    secretEnc: Uint8Array,
    expiresAt: Date,
  ): Promise<User | null> {
    const [row] = await this.db
      .update(users)
      .set({
        mfaPendingSecretEnc: secretEnc,
        mfaPendingExpiresAt: expiresAt,
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, id), eq(users.mfaEnabled, false), isNull(users.deletedAt)))
      .returning();
    return row === undefined ? null : toPublicUser(row);
  }

  /**
   * Promotes the pending secret to the active one. Conditional on the
   * pending ciphertext still being the one the caller verified the code
   * against and still being unexpired, so a concurrent /setup cannot swap
   * the secret between verify and commit. Records the accepted step for
   * replay protection. Returns null when the condition fails.
   */
  async activatePendingMfa(
    id: string,
    expectedPendingEnc: Uint8Array,
    acceptedStep: number,
    now: Date,
  ): Promise<User | null> {
    const [row] = await this.db
      .update(users)
      .set({
        mfaEnabled: true,
        mfaSecretEnc: sql`${users.mfaPendingSecretEnc}`,
        mfaPendingSecretEnc: null,
        mfaPendingExpiresAt: null,
        mfaLastUsedStep: acceptedStep,
        updatedAt: now,
      })
      .where(
        and(
          eq(users.id, id),
          eq(users.mfaEnabled, false),
          eq(users.mfaPendingSecretEnc, expectedPendingEnc),
          gt(users.mfaPendingExpiresAt, now),
        ),
      )
      .returning();
    return row === undefined ? null : toPublicUser(row);
  }

  /**
   * TOTP replay guard: advances `mfa_last_used_step` to `step` only if it is
   * strictly newer than the last accepted one. Exactly one of two concurrent
   * submissions of the same code wins. Returns whether this call consumed
   * the step.
   */
  async consumeMfaStep(id: string, step: number): Promise<boolean> {
    const rows = await this.db
      .update(users)
      .set({ mfaLastUsedStep: step })
      .where(
        and(
          eq(users.id, id),
          eq(users.mfaEnabled, true),
          or(isNull(users.mfaLastUsedStep), lt(users.mfaLastUsedStep, step)),
        ),
      )
      .returning({ id: users.id });
    return rows.length > 0;
  }

  /** Turns MFA off and clears every secret column, active and pending. */
  async clearMfa(id: string): Promise<User | null> {
    const [row] = await this.db
      .update(users)
      .set({
        mfaEnabled: false,
        mfaSecretEnc: null,
        mfaPendingSecretEnc: null,
        mfaPendingExpiresAt: null,
        mfaLastUsedStep: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, id))
      .returning();
    return row === undefined ? null : toPublicUser(row);
  }

  /**
   * Raises a user's global role to `to` only when the current role is one
   * of `from`. Never demotes and never touches roles outside `from` (admin,
   * superadmin, driver). Returns the updated row, or null when the guard did
   * not match (role already equal/higher, or outside the promotable set).
   */
  async promoteRole(id: string, to: UserRole, from: readonly UserRole[]): Promise<User | null> {
    if (from.length === 0) return null;
    const [row] = await this.db
      .update(users)
      .set({ role: to, updatedAt: new Date() })
      .where(and(eq(users.id, id), inArray(users.role, [...from]), isNull(users.deletedAt)))
      .returning();
    return row === undefined ? null : toPublicUser(row);
  }

  async recordLogin(id: string, at: Date): Promise<void> {
    await this.db
      .update(users)
      .set({ lastLoginAt: at, updatedAt: new Date() })
      .where(eq(users.id, id));
  }

  async softDelete(id: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(users)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(users.id, id), isNull(users.deletedAt)));
  }

  /**
   * Irreversible account deletion at the identity root: scrubs the
   * directly-identifying and Restricted-PII columns and stamps `deleted_at`
   * in one atomic UPDATE. Returns the (now anonymized) row, or `null` when no
   * live row matched — the `deleted_at IS NULL` guard makes a second
   * concurrent delete a no-op instead of re-scrubbing.
   *
   * Scrubbed columns and rationale:
   *   - email      → unique, non-routable tombstone token. The column is
   *                  NOT NULL UNIQUE so it cannot be nulled; tokenizing also
   *                  frees the user's real address for a future re-signup.
   *   - phone, firstName, lastName → null (directly identifying).
   *   - dateOfBirth (legacy + sealed), mfaSecretEnc → null (Restricted —
   *                  spec §8.1).
   *   - kycProvider, kycProviderRef → null (the Persona inquiry id links
   *                  the shell back to the provider's identity record; the
   *                  statutory age-verification proof lives on
   *                  `age_verifications`, which is retained). Audit M-19.
   *   - mfaEnabled → false (the secret is gone; keep the flag consistent).
   *   - passwordHash → non-verifiable sentinel (see ANONYMIZED_PASSWORD_HASH).
   *
   * Compliance-retained rows (orders, age_verifications, id documents,
   * payment_transactions) are deliberately untouched — they carry their own
   * statutory retention and now reference an anonymized shell.
   */
  async anonymizeAndSoftDelete(id: string, now: Date = new Date()): Promise<User | null> {
    const [row] = await this.db
      .update(users)
      .set({
        email: `deleted+${id}@${ANONYMIZED_EMAIL_DOMAIN}`,
        phone: null,
        firstName: null,
        lastName: null,
        dateOfBirth: null,
        dateOfBirthEnc: null,
        kycProvider: null,
        kycProviderRef: null,
        mfaEnabled: false,
        mfaSecretEnc: null,
        passwordHash: ANONYMIZED_PASSWORD_HASH,
        deletedAt: now,
        updatedAt: now,
      })
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .returning();
    return row === undefined ? null : toPublicUser(row);
  }
}

export class UserAddressesRepository extends BaseRepository {
  async findById(id: string): Promise<UserAddress | null> {
    const rows = await this.db
      .select({
        id: userAddresses.id,
        userId: userAddresses.userId,
        label: userAddresses.label,
        line1: userAddresses.line1,
        line2: userAddresses.line2,
        city: userAddresses.city,
        region: userAddresses.region,
        postalCode: userAddresses.postalCode,
        country: userAddresses.country,
        location: ADDRESS_LOCATION_SQL,
        isDefault: userAddresses.isDefault,
        isValidated: userAddresses.isValidated,
        validatedAt: userAddresses.validatedAt,
        deliveryInstructions: userAddresses.deliveryInstructions,
        createdAt: userAddresses.createdAt,
        updatedAt: userAddresses.updatedAt,
        deletedAt: userAddresses.deletedAt,
      })
      .from(userAddresses)
      .where(eq(userAddresses.id, id))
      .limit(1);
    const row = rows[0];
    return row === undefined ? null : inflateAddress(row);
  }

  async listForUser(userId: string): Promise<readonly UserAddress[]> {
    const rows = await this.db
      .select({
        id: userAddresses.id,
        userId: userAddresses.userId,
        label: userAddresses.label,
        line1: userAddresses.line1,
        line2: userAddresses.line2,
        city: userAddresses.city,
        region: userAddresses.region,
        postalCode: userAddresses.postalCode,
        country: userAddresses.country,
        location: ADDRESS_LOCATION_SQL,
        isDefault: userAddresses.isDefault,
        isValidated: userAddresses.isValidated,
        validatedAt: userAddresses.validatedAt,
        deliveryInstructions: userAddresses.deliveryInstructions,
        createdAt: userAddresses.createdAt,
        updatedAt: userAddresses.updatedAt,
        deletedAt: userAddresses.deletedAt,
      })
      .from(userAddresses)
      .where(and(eq(userAddresses.userId, userId), isNull(userAddresses.deletedAt)))
      .orderBy(desc(userAddresses.isDefault), desc(userAddresses.createdAt));
    return rows.map((row) => inflateAddress(row));
  }

  /**
   * Every address a user has ever saved, including soft-deleted rows — the
   * data-export surface (`GET /v1/me/export`). Newest first.
   */
  async listAllForUser(userId: string): Promise<readonly UserAddress[]> {
    const rows = await this.db
      .select({
        id: userAddresses.id,
        userId: userAddresses.userId,
        label: userAddresses.label,
        line1: userAddresses.line1,
        line2: userAddresses.line2,
        city: userAddresses.city,
        region: userAddresses.region,
        postalCode: userAddresses.postalCode,
        country: userAddresses.country,
        location: ADDRESS_LOCATION_SQL,
        isDefault: userAddresses.isDefault,
        isValidated: userAddresses.isValidated,
        validatedAt: userAddresses.validatedAt,
        deliveryInstructions: userAddresses.deliveryInstructions,
        createdAt: userAddresses.createdAt,
        updatedAt: userAddresses.updatedAt,
        deletedAt: userAddresses.deletedAt,
      })
      .from(userAddresses)
      .where(eq(userAddresses.userId, userId))
      .orderBy(desc(userAddresses.createdAt));
    return rows.map((row) => inflateAddress(row));
  }

  async create(input: CreateUserAddressInput): Promise<UserAddress> {
    const id = input.id ?? newId();
    const [inserted] = await this.db
      .insert(userAddresses)
      .values({ ...input, id, location: pointToSql(input.location) })
      .returning({ id: userAddresses.id });
    if (inserted === undefined) throw new RepositoryError('user_addresses insert returned no row');
    const row = await this.findById(inserted.id);
    if (row === null)
      throw new RepositoryError(`user_addresses ${inserted.id} disappeared after insert`);
    return row;
  }

  /**
   * Partial update for the user-mutable address fields. Returns the inflated
   * row (location parsed back into a GeoPoint), or `null` if no row matches —
   * the caller decides whether that means 404 or cross-user RLS reject.
   * `setDefault` is the only path for flipping `is_default`.
   *
   * Validation flag (audit H-2): pass `verification` when the API has just
   * geocoded the patched address server-side; the row is then stamped
   * `is_validated = true`. Without it, any change to a location-bearing
   * field (street, city, region, ZIP, country, coordinates) clears the flag,
   * so an unverified edit can never inherit an earlier verification.
   *
   * A verified update is conditional: it applies only while the row's
   * street, city, region, ZIP and country still equal
   * `verification.ifUnchanged` (the values the geocoded address was merged
   * from). If a concurrent PATCH changed any of them, nothing is written and
   * `null` comes back; the caller re-reads, re-geocodes and retries.
   */
  async update(
    id: string,
    patch: UpdateUserAddressPatch,
    verification?: AddressVerificationStamp,
  ): Promise<UserAddress | null> {
    const { location, ...rest } = patch;
    const touchesLocation =
      location !== undefined ||
      patch.line1 !== undefined ||
      patch.city !== undefined ||
      patch.region !== undefined ||
      patch.postalCode !== undefined ||
      patch.country !== undefined;
    const validation =
      verification !== undefined
        ? { isValidated: true, validatedAt: verification.validatedAt }
        : touchesLocation
          ? { isValidated: false, validatedAt: null }
          : {};
    const payload = {
      ...rest,
      ...(location !== undefined ? { location: pointToSql(location) } : {}),
      ...validation,
      updatedAt: new Date(),
    };
    const unchanged =
      verification === undefined
        ? []
        : [
            eq(userAddresses.line1, verification.ifUnchanged.line1),
            eq(userAddresses.city, verification.ifUnchanged.city),
            eq(userAddresses.region, verification.ifUnchanged.region),
            eq(userAddresses.postalCode, verification.ifUnchanged.postalCode),
            eq(userAddresses.country, verification.ifUnchanged.country),
          ];
    const [updated] = await this.db
      .update(userAddresses)
      .set(payload)
      .where(and(eq(userAddresses.id, id), isNull(userAddresses.deletedAt), ...unchanged))
      .returning({ id: userAddresses.id });
    if (updated === undefined) return null;
    return this.findById(updated.id);
  }

  async setDefault(userId: string, addressId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .update(userAddresses)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(and(eq(userAddresses.userId, userId), eq(userAddresses.isDefault, true)));
      await tx
        .update(userAddresses)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(and(eq(userAddresses.id, addressId), eq(userAddresses.userId, userId)));
    });
  }

  async softDelete(id: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(userAddresses)
      .set({ deletedAt: now, updatedAt: now, isDefault: false })
      .where(and(eq(userAddresses.id, id), isNull(userAddresses.deletedAt)));
  }

  /**
   * Soft-deletes every live address a user owns in one statement — the
   * address arm of account deletion. Clears `is_default` in the same write so
   * the one-default partial unique index never trips. Returns the number of
   * rows tombstoned. The rows are retained (FK from `orders` is ON DELETE
   * RESTRICT) so historical deliveries keep a valid reference.
   */
  async softDeleteAllForUser(userId: string, now: Date = new Date()): Promise<number> {
    const result = await this.db
      .update(userAddresses)
      .set({ deletedAt: now, updatedAt: now, isDefault: false })
      .where(and(eq(userAddresses.userId, userId), isNull(userAddresses.deletedAt)));
    return result.count;
  }
  /**
   * Account-deletion arm for addresses (audit M-19). Soft-delete alone left
   * the street address, geocode and gate codes readable for every address
   * the user ever saved. This scrubs the identifying fields on ALL of the
   * user's rows (including ones soft-deleted earlier) and tombstones them:
   *   - line1 → ANONYMIZED_ADDRESS_LINE (column is NOT NULL)
   *   - line2, label, deliveryInstructions → null
   *   - location → POINT(0 0) (column is NOT NULL; null island is an
   *     unmistakable sentinel no delivery polygon contains)
   * City / region / postal code are kept: coarse, non-identifying, and what
   * the retained order rows aggregate on. The rows themselves stay because
   * `orders.delivery_address_id` is ON DELETE RESTRICT; the order's own
   * `delivery_address_snapshot` is the statutory delivery record (5-year
   * OCM retention) and is intentionally untouched. Returns rows scrubbed.
   */
  async anonymizeAllForUser(userId: string, now: Date = new Date()): Promise<number> {
    const result = await this.db
      .update(userAddresses)
      .set({
        line1: ANONYMIZED_ADDRESS_LINE,
        line2: null,
        label: null,
        deliveryInstructions: null,
        location: pointToSql(ANONYMIZED_LOCATION),
        isDefault: false,
        deletedAt: sql`coalesce(${userAddresses.deletedAt}, ${now.toISOString()}::timestamptz)`,
        updatedAt: now,
      })
      .where(eq(userAddresses.userId, userId));
    return result.count;
  }
}

export class UserIdDocumentsRepository extends BaseRepository {
  async create(
    input: Omit<NewUserIdDocument, 'id'> & { readonly id?: string },
  ): Promise<UserIdDocument> {
    const [row] = await this.db
      .insert(userIdDocuments)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('user_id_documents insert returned no row');
    return row;
  }

  async listForUser(userId: string): Promise<readonly UserIdDocument[]> {
    return this.db
      .select()
      .from(userIdDocuments)
      .where(eq(userIdDocuments.userId, userId))
      .orderBy(desc(userIdDocuments.createdAt));
  }

  async markVerified(id: string, verificationRef: string): Promise<UserIdDocument | null> {
    const [row] = await this.db
      .update(userIdDocuments)
      .set({
        verified: true,
        verifiedAt: new Date(),
        verificationRef,
        updatedAt: new Date(),
      })
      .where(eq(userIdDocuments.id, id))
      .returning();
    return row ?? null;
  }
}

export interface RotateSessionInput {
  readonly predecessorId: string;
  readonly successor: Omit<NewSession, 'id'> & { readonly id?: string };
}

export class SessionsRepository extends BaseRepository {
  async create(input: Omit<NewSession, 'id'> & { readonly id?: string }): Promise<Session> {
    const [row] = await this.db
      .insert(sessions)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('sessions insert returned no row');
    return row;
  }

  async findById(id: string): Promise<Session | null> {
    const [row] = await this.db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    return row ?? null;
  }

  /**
   * Returns any session matching the hash — including rotated or revoked
   * ones. The caller inspects `rotatedAt`/`revokedAt` to decide whether the
   * incoming refresh is fresh, a reuse attempt, or a stale revoked token.
   */
  async findByRefreshTokenHash(hash: Uint8Array): Promise<Session | null> {
    const [row] = await this.db
      .select()
      .from(sessions)
      .where(eq(sessions.refreshTokenHash, hash))
      .limit(1);
    return row ?? null;
  }

  /**
   * Atomically issues a successor session and stamps the predecessor with
   * `rotated_at` + `rotated_to`. The whole operation runs in a single
   * transaction so a refresh either fully succeeds or leaves the
   * predecessor still usable — we never end up with two simultaneously
   * valid refresh tokens in the same family.
   */
  async rotate(input: RotateSessionInput): Promise<Session | null> {
    return this.db.transaction(async (tx) => {
      const successorId = input.successor.id ?? newId();
      // Lock the predecessor FIRST, conditionally. Two concurrent
      // rotations of the same token serialize on this row lock; the loser
      // re-evaluates `rotated_at IS NULL` after the winner commits, matches
      // zero rows and gets `null` back, which the service treats as reuse
      // (family revoke + TOKEN_REVOKED) instead of a 500 (L-6). The
      // successor is inserted before the predecessor is stamped because
      // `rotated_to` is a foreign key to sessions.id.
      const [locked] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.id, input.predecessorId),
            isNull(sessions.rotatedAt),
            isNull(sessions.revokedAt),
          ),
        )
        .for('update');
      if (locked === undefined) return null;
      const [successor] = await tx
        .insert(sessions)
        .values({ ...input.successor, id: successorId })
        .returning();
      if (successor === undefined) throw new RepositoryError('sessions insert returned no row');
      await tx
        .update(sessions)
        .set({ rotatedAt: new Date(), rotatedTo: successorId })
        .where(eq(sessions.id, input.predecessorId));
      return successor;
    });
  }

  async touch(id: string, at: Date): Promise<void> {
    await this.db.update(sessions).set({ lastUsedAt: at }).where(eq(sessions.id, id));
  }

  async revoke(id: string): Promise<void> {
    await this.db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, id));
  }

  /**
   * Revocation status of one session for the access-token check (M-6).
   * Returns null when no row exists.
   */
  async findRevocationState(
    id: string,
  ): Promise<{ readonly userId: string; readonly revoked: boolean } | null> {
    const [row] = await this.db
      .select({ userId: sessions.userId, revokedAt: sessions.revokedAt })
      .from(sessions)
      .where(eq(sessions.id, id))
      .limit(1);
    if (row === undefined) return null;
    return { userId: row.userId, revoked: row.revokedAt !== null };
  }

  /** Ids of every session in a family, revoked or not (for cache eviction). */
  async listIdsForFamily(familyId: string): Promise<readonly string[]> {
    const rows = await this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.familyId, familyId));
    return rows.map((r) => r.id);
  }

  /**
   * Revokes every non-revoked row in a refresh-token family. Called when a
   * reuse is detected: every chain descended from the original login is
   * burned so the attacker holding the stolen token cannot continue. The
   * legitimate user is forced to log in again.
   */
  async revokeFamily(familyId: string): Promise<number> {
    const result = await this.db
      .update(sessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(sessions.familyId, familyId), isNull(sessions.revokedAt)));
    return result.count;
  }

  /** Every session row for a user, newest first — data export. */
  async listForUser(userId: string): Promise<readonly Session[]> {
    return this.db
      .select()
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .orderBy(desc(sessions.createdAt));
  }

  /**
   * Account-deletion arm for sessions (audit M-19): revokes every live
   * session AND scrubs the device/network trail (IP, user agent, device id,
   * device fingerprint) from every session row the user ever had, revoked or
   * not. Expired rows are eventually hard-deleted by `deleteExpired`, but
   * until then they must not tie the anonymized shell to an IP or device.
   * Returns the number of rows scrubbed.
   */
  async revokeAndScrubAllForUser(userId: string, now: Date = new Date()): Promise<number> {
    const result = await this.db
      .update(sessions)
      .set({
        revokedAt: sql`coalesce(${sessions.revokedAt}, ${now.toISOString()}::timestamptz)`,
        ipAddress: null,
        userAgent: null,
        deviceId: null,
        deviceFingerprint: null,
      })
      .where(eq(sessions.userId, userId));
    return result.count;
  }

  /** Revokes every live session for a user; returns the revoked ids. */
  async revokeAllForUser(userId: string): Promise<readonly string[]> {
    const rows = await this.db
      .update(sessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
      .returning({ id: sessions.id });
    return rows.map((r) => r.id);
  }

  async deleteExpired(now: Date): Promise<number> {
    const result = await this.db.delete(sessions).where(lt(sessions.expiresAt, now));
    return result.count;
  }
}

export class PasswordResetTokensRepository extends BaseRepository {
  async create(
    input: Omit<NewPasswordResetToken, 'id'> & { readonly id?: string },
  ): Promise<PasswordResetToken> {
    const [row] = await this.db
      .insert(passwordResetTokens)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined)
      throw new RepositoryError('password_reset_tokens insert returned no row');
    return row;
  }

  /**
   * Looks up a token by the SHA-256 of the presented code. Returns the row
   * regardless of `used_at` / `expires_at` — the service inspects those to
   * choose a precise error. The lookup is keyed by the secret hash, so
   * returning expired/used rows leaks nothing.
   */
  async findByCodeHash(codeHash: Uint8Array): Promise<PasswordResetToken | null> {
    const [row] = await this.db
      .select()
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.codeHash, codeHash))
      .limit(1);
    return row ?? null;
  }

  /**
   * Atomically consumes a token. The `used_at IS NULL` guard makes this the
   * single-use chokepoint: if two requests race on the same code, exactly one
   * UPDATE matches and the other gets `false`. Returns whether this call was
   * the one to consume it.
   */
  async markUsed(id: string, usedAt = new Date()): Promise<boolean> {
    const rows = await this.db
      .update(passwordResetTokens)
      .set({ usedAt })
      .where(and(eq(passwordResetTokens.id, id), isNull(passwordResetTokens.usedAt)))
      .returning({ id: passwordResetTokens.id });
    return rows.length > 0;
  }

  /**
   * Stamps `used_at` on every still-active token for a user. Called when a
   * fresh reset is requested so previously emailed codes are immediately
   * dead, and after a successful reset to sweep any siblings. Returns the
   * number of tokens invalidated.
   */
  async invalidateAllActiveForUser(userId: string, at = new Date()): Promise<number> {
    const result = await this.db
      .update(passwordResetTokens)
      .set({ usedAt: at })
      .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)));
    return result.count;
  }

  async deleteExpired(now: Date): Promise<number> {
    const result = await this.db
      .delete(passwordResetTokens)
      .where(lt(passwordResetTokens.expiresAt, now));
    return result.count;
  }
}
