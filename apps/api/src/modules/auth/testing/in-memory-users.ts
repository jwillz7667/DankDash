/**
 * In-memory UsersRepository slice for the auth unit tests. Models the
 * conditional writes the real repository relies on (pending-secret
 * ciphertext + expiry match on activation, strictly increasing TOTP step on
 * consume) so the service-level replay and race behaviour is meaningful.
 * Test-only; never wired into a module.
 */
import { DomainError } from '@dankdash/types';
import type { NewUser, User, UsersRepository } from '@dankdash/db';

export function makeTestUser(overrides: Partial<User> = {}): User {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: 'user_test_id',
    email: 'jane@example.com',
    phone: null,
    passwordHash: '$argon2id$placeholder',
    role: 'customer',
    status: 'pending_kyc',
    firstName: 'Jane',
    lastName: 'Doe',
    dateOfBirth: '1990-01-01',
    kycVerifiedAt: null,
    kycProvider: null,
    kycProviderRef: null,
    mfaEnabled: false,
    mfaSecretEnc: null,
    mfaPendingSecretEnc: null,
    mfaPendingExpiresAt: null,
    mfaLastUsedStep: null,
    lastLoginAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

/**
 * Mimics the postgres-js unique-violation error the real repository surfaces
 * (SQLSTATE 23505 on `code`), which is all auth.service inspects.
 */
class FakeUniqueViolation extends DomainError {
  public readonly code = '23505';
  public readonly statusCode = 409;

  constructor() {
    super('duplicate key value violates unique constraint');
  }
}

type Slice = Pick<
  UsersRepository,
  | 'findById'
  | 'findByEmail'
  | 'create'
  | 'update'
  | 'recordLogin'
  | 'setPendingMfaSecret'
  | 'activatePendingMfa'
  | 'consumeMfaStep'
  | 'clearMfa'
>;

export class InMemoryUsers implements Slice {
  public readonly rows = new Map<string, User>();
  public uniqueViolation = false;
  public lastLoginAt: Date | null = null;

  put(user: User): User {
    this.rows.set(user.id, user);
    return user;
  }

  findById(id: string): Promise<User | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  findByEmail(email: string): Promise<User | null> {
    for (const row of this.rows.values()) {
      if (row.email.toLowerCase() === email.toLowerCase()) return Promise.resolve(row);
    }
    return Promise.resolve(null);
  }

  create(input: Omit<NewUser, 'id'> & { readonly id?: string }): Promise<User> {
    if (this.uniqueViolation) {
      return Promise.reject(new FakeUniqueViolation());
    }
    const id = input.id ?? `user_${String(this.rows.size + 1)}`;
    return Promise.resolve(this.put(makeTestUser({ ...(input as Partial<User>), id })));
  }

  update(id: string, patch: Partial<Omit<NewUser, 'id' | 'createdAt'>>): Promise<User | null> {
    const existing = this.rows.get(id);
    if (existing === undefined) return Promise.resolve(null);
    return Promise.resolve(this.put({ ...existing, ...(patch as Partial<User>) }));
  }

  recordLogin(id: string, at: Date): Promise<void> {
    this.lastLoginAt = at;
    const existing = this.rows.get(id);
    if (existing !== undefined) this.put({ ...existing, lastLoginAt: at });
    return Promise.resolve();
  }

  setPendingMfaSecret(id: string, secretEnc: Uint8Array, expiresAt: Date): Promise<User | null> {
    const existing = this.rows.get(id);
    if (existing === undefined || existing.mfaEnabled) return Promise.resolve(null);
    return Promise.resolve(
      this.put({ ...existing, mfaPendingSecretEnc: secretEnc, mfaPendingExpiresAt: expiresAt }),
    );
  }

  activatePendingMfa(
    id: string,
    expectedPendingEnc: Uint8Array,
    acceptedStep: number,
    now: Date,
  ): Promise<User | null> {
    const u = this.rows.get(id);
    if (
      u === undefined ||
      u.mfaEnabled ||
      u.mfaPendingSecretEnc === null ||
      u.mfaPendingExpiresAt === null ||
      Buffer.compare(Buffer.from(u.mfaPendingSecretEnc), Buffer.from(expectedPendingEnc)) !== 0 ||
      u.mfaPendingExpiresAt.getTime() <= now.getTime()
    ) {
      return Promise.resolve(null);
    }
    return Promise.resolve(
      this.put({
        ...u,
        mfaEnabled: true,
        mfaSecretEnc: u.mfaPendingSecretEnc,
        mfaPendingSecretEnc: null,
        mfaPendingExpiresAt: null,
        mfaLastUsedStep: acceptedStep,
      }),
    );
  }

  consumeMfaStep(id: string, step: number): Promise<boolean> {
    const u = this.rows.get(id);
    if (u?.mfaEnabled !== true) return Promise.resolve(false);
    if (u.mfaLastUsedStep !== null && u.mfaLastUsedStep >= step) return Promise.resolve(false);
    this.put({ ...u, mfaLastUsedStep: step });
    return Promise.resolve(true);
  }

  clearMfa(id: string): Promise<User | null> {
    const u = this.rows.get(id);
    if (u === undefined) return Promise.resolve(null);
    return Promise.resolve(
      this.put({
        ...u,
        mfaEnabled: false,
        mfaSecretEnc: null,
        mfaPendingSecretEnc: null,
        mfaPendingExpiresAt: null,
        mfaLastUsedStep: null,
      }),
    );
  }
}
