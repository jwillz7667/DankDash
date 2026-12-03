/**
 * Time-based One-Time Password (TOTP) MFA service.
 *
 * Algorithm: SHA-1 / 6 digits / 30s step (RFC 6238 + Google Authenticator
 * defaults). The secret is a fresh 160-bit base32 string per enrollment.
 *
 * Lifecycle (L-5, contracts doc "Auth and MFA"):
 *
 *   beginEnrollment → the SERVER generates the secret, encrypts it
 *                     (AES-256-GCM, AAD `users.mfa_secret_enc`) and stores it
 *                     as the user's PENDING secret for 10 minutes. Returns
 *                     the secret + otpauth URL once so the user can scan it.
 *                     The caller (AuthService) has already re-verified the
 *                     current password. 409 MFA_ALREADY_ENROLLED if enabled.
 *
 *   confirmEnrollment → user submits a code from the authenticator. It must
 *                       match the pending secret; the pending secret is then
 *                       promoted to the active one in a single conditional
 *                       UPDATE (same ciphertext, still unexpired) and the
 *                       matched time step is recorded.
 *
 *   verifyCode → decrypt the active secret, find the matching step within
 *                ±window, then CONSUME that step with a conditional UPDATE
 *                (`mfa_last_used_step < step`). A replay of an accepted code,
 *                or a concurrent duplicate submission, fails.
 *
 *   disable → current code (consumed like verifyCode) + current password
 *             (checked by AuthService), then every secret column is cleared.
 *
 * Every code check is behind the per-account `mfa` failure cap
 * (AuthAttemptLimiter: 5 failures / 15 minutes) and a failure counts
 * against it.
 *
 * The secret never leaves the API process in plaintext after setup returns.
 * A DBA with raw row access cannot derive TOTP codes.
 *
 * Backup / recovery codes are not implemented yet: the recovery flow needs a
 * product decision (tracked in the 2026-12-02 remediation report).
 */
import { UsersRepository, type EncryptionService, type User } from '@dankdash/db';
import { AuthError, ConflictError, NotFoundError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import speakeasy from 'speakeasy';
import type { AuthAttemptLimiter } from '../auth-attempt-limiter.js';

const MFA_SECRET_AAD = 'users.mfa_secret_enc';
const DEFAULT_DIGITS = 6;
const DEFAULT_STEP_SECONDS = 30;
const DEFAULT_WINDOW = 1;
const DEFAULT_ISSUER = 'DankDash';
const DEFAULT_SECRET_BYTES = 20; // 160-bit, matches Google Authenticator spec
export const PENDING_ENROLLMENT_TTL_MS = 10 * 60 * 1000;

export interface MfaServiceConfig {
  /** Issuer string shown by authenticator apps. */
  readonly issuer?: string;
  /** ±N step tolerance. Default 1 (±30s) — same as Google's docs recommend. */
  readonly window?: number;
  /** Clock injection for deterministic tests. */
  readonly clock?: () => Date;
  /**
   * Source of randomness for new secrets. Defaults to speakeasy's internal
   * (crypto.randomBytes). Exposed for tests that need a known secret.
   */
  readonly secretFactory?: () => SecretMaterial;
}

export interface SecretMaterial {
  readonly base32: string;
}

export interface MfaEnrollment {
  readonly secretBase32: string;
  readonly otpauthUrl: string;
  readonly expiresAt: Date;
}

export interface BeginEnrollmentInput {
  readonly userId: string;
  /** Used to label the entry in the user's authenticator app (typically email). */
  readonly accountLabel: string;
}

export interface ConfirmEnrollmentInput {
  readonly userId: string;
  readonly currentCode: string;
}

export interface VerifyCodeInput {
  readonly userId: string;
  readonly code: string;
}

export interface DisableMfaInput {
  readonly userId: string;
  readonly currentCode: string;
}

type MfaUsers = Pick<
  UsersRepository,
  'findById' | 'setPendingMfaSecret' | 'activatePendingMfa' | 'consumeMfaStep' | 'clearMfa'
>;

type Limiter = Pick<AuthAttemptLimiter, 'assertNotLocked' | 'recordFailure' | 'recordSuccess'>;

@Injectable()
export class MfaService {
  private readonly issuer: string;
  private readonly window: number;
  private readonly clock: () => Date;
  private readonly secretFactory: () => SecretMaterial;

  constructor(
    private readonly users: MfaUsers,
    private readonly encryption: EncryptionService,
    private readonly limiter: Limiter,
    config: MfaServiceConfig = {},
  ) {
    this.issuer = config.issuer ?? DEFAULT_ISSUER;
    this.window = config.window ?? DEFAULT_WINDOW;
    this.clock = config.clock ?? ((): Date => new Date());
    this.secretFactory =
      config.secretFactory ??
      ((): SecretMaterial => speakeasy.generateSecret({ length: DEFAULT_SECRET_BYTES }));
  }

  async beginEnrollment(input: BeginEnrollmentInput): Promise<MfaEnrollment> {
    const user = await this.requireUser(input.userId);
    if (user.mfaEnabled) throw alreadyEnrolled();
    const { base32 } = this.secretFactory();
    const expiresAt = new Date(this.clock().getTime() + PENDING_ENROLLMENT_TTL_MS);
    const encrypted = this.encryption.encryptString(base32, MFA_SECRET_AAD);
    const staged = await this.users.setPendingMfaSecret(input.userId, encrypted, expiresAt);
    // Null here means MFA got enabled between the read and the write.
    if (staged === null) throw alreadyEnrolled();
    const otpauthUrl = speakeasy.otpauthURL({
      secret: base32,
      label: `${this.issuer}:${input.accountLabel}`,
      issuer: this.issuer,
      encoding: 'base32',
      algorithm: 'sha1',
      digits: DEFAULT_DIGITS,
      period: DEFAULT_STEP_SECONDS,
    });
    return { secretBase32: base32, otpauthUrl, expiresAt };
  }

  async confirmEnrollment(input: ConfirmEnrollmentInput): Promise<User> {
    const scope = { kind: 'mfa', userId: input.userId } as const;
    await this.limiter.assertNotLocked(scope);
    const user = await this.requireUser(input.userId);
    if (user.mfaEnabled) throw alreadyEnrolled();
    const now = this.clock();
    const pending = user.mfaPendingSecretEnc;
    if (
      pending === null ||
      user.mfaPendingExpiresAt === null ||
      user.mfaPendingExpiresAt.getTime() <= now.getTime()
    ) {
      throw new ConflictError(
        'MFA_ENROLLMENT_NOT_STARTED',
        'no pending MFA enrollment; call /v1/auth/mfa/setup first',
      );
    }
    const step = this.matchStep(
      this.encryption.decryptString(pending, MFA_SECRET_AAD),
      input.currentCode,
    );
    if (step === null) {
      await this.limiter.recordFailure(scope);
      throw new AuthError('MFA_CODE_INVALID', 'TOTP code did not match the pending secret');
    }
    const activated = await this.users.activatePendingMfa(input.userId, pending, step, now);
    if (activated === null) {
      // The pending secret was replaced or expired between read and write.
      throw new ConflictError(
        'MFA_ENROLLMENT_NOT_STARTED',
        'the pending MFA enrollment changed; start setup again',
      );
    }
    await this.limiter.recordSuccess(scope);
    return activated;
  }

  async verifyCode(input: VerifyCodeInput): Promise<void> {
    const scope = { kind: 'mfa', userId: input.userId } as const;
    await this.limiter.assertNotLocked(scope);
    const user = await this.requireUser(input.userId);
    const secret = this.activeSecret(user);
    const step = this.matchStep(secret, input.code);
    // A matching code whose step was already used is a replay: same error,
    // same failure count as a wrong code.
    if (step === null || !(await this.users.consumeMfaStep(input.userId, step))) {
      await this.limiter.recordFailure(scope);
      throw new AuthError('MFA_CODE_INVALID', 'TOTP code did not match');
    }
    await this.limiter.recordSuccess(scope);
  }

  async disable(input: DisableMfaInput): Promise<void> {
    await this.verifyCode({ userId: input.userId, code: input.currentCode });
    const updated = await this.users.clearMfa(input.userId);
    if (updated === null) throw new NotFoundError('User', input.userId);
  }

  private activeSecret(user: User): string {
    if (!user.mfaEnabled || user.mfaSecretEnc === null) {
      throw new ConflictError('MFA_NOT_ENROLLED', 'user has not enrolled in MFA');
    }
    return this.encryption.decryptString(user.mfaSecretEnc, MFA_SECRET_AAD);
  }

  private async requireUser(userId: string): Promise<User> {
    const user = await this.users.findById(userId);
    if (user?.deletedAt !== null) {
      throw new NotFoundError('User', userId);
    }
    return user;
  }

  /**
   * Returns the absolute TOTP step (unix seconds / 30) the code matches
   * within ±window, or null. The step is what replay protection records.
   */
  private matchStep(secretBase32: string, code: string): number | null {
    // Strip whitespace defensively — users often paste codes from an
    // authenticator app and include a space between the two groups of three.
    const cleaned = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleaned)) return null;
    const time = Math.floor(this.clock().getTime() / 1000);
    const result = speakeasy.totp.verifyDelta({
      secret: secretBase32,
      encoding: 'base32',
      token: cleaned,
      window: this.window,
      step: DEFAULT_STEP_SECONDS,
      digits: DEFAULT_DIGITS,
      algorithm: 'sha1',
      time,
    });
    if (result === undefined) return null;
    return Math.floor(time / DEFAULT_STEP_SECONDS) + result.delta;
  }
}

function alreadyEnrolled(): ConflictError {
  return new ConflictError(
    'MFA_ALREADY_ENROLLED',
    'MFA is already enabled — disable it first to re-enroll',
  );
}
