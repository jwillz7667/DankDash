/**
 * Auth orchestration.
 *
 * Composes the leaf services (PasswordService, JwtService, RefreshTokenService,
 * MfaService) and the UsersRepository into the eight controller-facing flows:
 *
 *   register   — hash password, insert user (status=pending_kyc), mint tokens.
 *                Unique-email/phone collisions surface as a single enumeration-
 *                safe ConflictError('ACCOUNT_ALREADY_REGISTERED').
 *
 *   login      — per-account failure cap first (H-16), then ALWAYS one argon2
 *                verify (missing / deleted / banned accounts burn the same
 *                work, so latency is not an existence or status oracle, L-6),
 *                then branch on user.mfaEnabled:
 *                  - MFA off                 → mint tokens (amr ['pwd']);
 *                                              privileged roles and accepted
 *                                              manager / owner staff get
 *                                              mfaEnrollmentRequired: true
 *                                              (JwtAuthGuard / VendorContextGuard
 *                                              gate them until enrolled)
 *                  - MFA on, no code         → return { status: 'mfa_required' }
 *                                              with an opaque challengeId (UI
 *                                              hint only — no server state)
 *                  - MFA on, code present    → verify + consume code, mint
 *                                              tokens with amr ['pwd','otp']
 *                No half-authenticated server state: the second call re-verifies
 *                password + code together, which avoids a Redis-backed challenge
 *                table and the cleanup story that comes with it.
 *
 *   refresh    — RefreshTokenService.rotate (atomic, family-aware reuse detect),
 *                mint a fresh access token bound to the successor session id,
 *                carrying the session's stored amr.
 *
 *   logout     — RefreshTokenService.revoke (whole family; idempotent).
 *
 *   mfaSetup / mfaConfirm / mfaVerify / mfaDisable — MfaService plus the
 *                re-authentication (current password) and session handling
 *                the contracts doc pins: confirm mints a fresh ['pwd','otp']
 *                session and revokes the caller's; disable needs code AND
 *                password and revokes every session.
 *
 *   socket ticket — 60s realtime handshake JWT for the caller's session.
 *
 * Every authenticated mint persists `users.last_login_at` so dashboards and
 * audit queries don't have to derive it from session rows.
 *
 * The service intentionally does NOT touch req/res — it returns plain DTOs.
 * The controller layer adapts them to HTTP responses (status codes, headers).
 */
import { UsersRepository, type DispensaryStaffRepository, type User } from '@dankdash/db';
import { AuthError, ConflictError, NotFoundError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { uuidv7 } from 'uuidv7';
import { AuthAttemptLimiter } from './auth-attempt-limiter.js';
import {
  AMR_PASSWORD,
  AMR_PASSWORD_OTP,
  holdsPrivilegedStaffMembership,
  isPrivilegedRole,
  type AuthMethod,
} from './auth-methods.js';
import { CurrentPasswordInvalidError } from './auth.errors.js';
import { JwtService } from './jwt/jwt.service.js';
import { RefreshTokenService } from './jwt/refresh-token.service.js';
import { MfaService } from './mfa/mfa.service.js';
import { PasswordService } from './password/password.service.js';
import { USER_REGISTERED_EVENT, UserRegisteredEvent } from './user-registered.events.js';
import type {
  LoginRequestDto,
  LoginResponse,
  MfaConfirmResponse,
  MfaSetupResponse,
  RegisterRequestDto,
  RegisterResponse,
  RefreshResponse,
  SocketTicketResponse,
  TokenPair,
  UserSummary,
} from './dto/index.js';
import type { AuthenticatedUser } from './guards/auth-types.js';

/** The one staff-membership read login needs (H-15/C-5 enrollment flag). */
export type StaffMembershipReader = Pick<DispensaryStaffRepository, 'listActiveForUser'>;

export interface AuthServiceConfig {
  readonly accessTtlSeconds: number;
  /** Clock injection for deterministic tests. */
  readonly clock?: () => Date;
}

export interface AuthRequestContext {
  readonly ipAddress?: string;
  readonly userAgent?: string;
  readonly deviceId?: string;
}

/**
 * The credential a checkout hand-off exchange yields: a bare access token
 * (no refresh half) plus its lifetime and the role it was minted for.
 */
export interface CheckoutSession {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
  readonly role: string;
}

export type RegisterInput = RegisterRequestDto;

export type LoginInput = LoginRequestDto;

@Injectable()
export class AuthService {
  private readonly accessTtl: number;
  private readonly clock: () => Date;

  constructor(
    private readonly users: UsersRepository,
    private readonly password: PasswordService,
    private readonly jwt: JwtService,
    private readonly refresh: RefreshTokenService,
    private readonly mfa: MfaService,
    private readonly events: EventEmitter2,
    private readonly limiter: AuthAttemptLimiter,
    private readonly staffMemberships: StaffMembershipReader,
    config: AuthServiceConfig,
  ) {
    this.accessTtl = config.accessTtlSeconds;
    this.clock = config.clock ?? ((): Date => new Date());
  }

  async register(input: RegisterInput, ctx: AuthRequestContext = {}): Promise<RegisterResponse> {
    const passwordHash = await this.password.hash(input.password);
    let created: User;
    try {
      created = await this.users.create({
        email: input.email,
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        passwordHash,
        firstName: input.firstName,
        lastName: input.lastName,
        dateOfBirth: input.dateOfBirth,
        role: 'customer',
        status: 'pending_kyc',
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Enumeration-safe: we do NOT tell the caller which field collided.
        // An attacker probing for registered emails or phones gets the same
        // response either way.
        throw new ConflictError(
          'ACCOUNT_ALREADY_REGISTERED',
          'an account is already registered with the provided email or phone',
        );
      }
      throw err;
    }

    // Post-create: fire the welcome notification off the in-process bus.
    // Emitted before token issuance so a slow/failed notifier never delays
    // the registration response; the listener swallows its own errors.
    this.events.emit(
      USER_REGISTERED_EVENT,
      new UserRegisteredEvent({ userId: created.id, firstName: input.firstName }),
    );

    const tokens = await this.issueTokens(created, ctx, AMR_PASSWORD);
    return { user: toUserSummary(created), tokens };
  }

  async login(input: LoginInput, ctx: AuthRequestContext = {}): Promise<LoginResponse> {
    const scope = { kind: 'login', email: input.email } as const;
    await this.limiter.assertNotLocked(scope);

    const user = await this.users.findByEmail(input.email);
    // Exactly one argon2 operation on every path (L-6): verify against the
    // stored hash when there is a verifiable one, otherwise burn a hash of
    // the input. Eligibility (deleted / banned / suspended) is only checked
    // AFTER that work, so it cannot be told apart by latency.
    const passwordOk = await this.verifyPasswordUniformly(input.password, user);
    if (
      user === null ||
      !passwordOk ||
      user.deletedAt !== null ||
      user.status === 'banned' ||
      user.status === 'suspended'
    ) {
      await this.limiter.recordFailure(scope);
      throw new AuthError('INVALID_CREDENTIALS', 'email or password is incorrect');
    }

    let amr: readonly AuthMethod[] = AMR_PASSWORD;
    if (user.mfaEnabled) {
      if (input.mfaCode === undefined) {
        const now = this.clock();
        // Challenge id is a correlation UUID for client UX — the server holds
        // no state keyed by it. The second /login call re-verifies password +
        // code together; no server-side challenge table means nothing to
        // expire, nothing to leak.
        return {
          status: 'mfa_required',
          challengeId: uuidv7(),
          challengeExpiresAt: new Date(now.getTime() + MFA_CHALLENGE_TTL_MS).toISOString(),
        };
      }
      // Per-user code failure cap + replay protection live in MfaService.
      await this.mfa.verifyCode({ userId: user.id, code: input.mfaCode });
      amr = AMR_PASSWORD_OTP;
    }

    await this.limiter.recordSuccess(scope);
    const tokens = await this.issueTokens(user, ctx, amr);
    return {
      status: 'authenticated',
      user: toUserSummary(user),
      tokens,
      mfaEnrollmentRequired: await this.mfaEnrollmentRequired(user),
    };
  }

  /**
   * A user without MFA owes enrollment when their global role is privileged
   * or when they hold an accepted manager / owner staff membership (H-15,
   * C-5). The second case covers a role the invite never raises (a driver
   * accepting a manager invite): VendorContextGuard demands a second factor
   * for that membership, so the client must be sent to enrollment.
   */
  private async mfaEnrollmentRequired(user: User): Promise<boolean> {
    if (user.mfaEnabled) return false;
    if (isPrivilegedRole(user.role)) return true;
    return holdsPrivilegedStaffMembership(await this.staffMemberships.listActiveForUser(user.id));
  }

  async refreshTokens(
    rawRefreshToken: string,
    ctx: AuthRequestContext = {},
  ): Promise<RefreshResponse> {
    const rotated = await this.refresh.rotate({
      rawToken: rawRefreshToken,
      ...(ctx.deviceId !== undefined ? { deviceId: ctx.deviceId } : {}),
      ...(ctx.ipAddress !== undefined ? { ipAddress: ctx.ipAddress } : {}),
      ...(ctx.userAgent !== undefined ? { userAgent: ctx.userAgent } : {}),
    });
    const user = await this.users.findById(rotated.userId);
    if (user === null) {
      // The session row outlived its user (cascade soft-delete should have
      // revoked first). Treat as a revoked token rather than a 404 — the
      // client should drop the refresh and re-authenticate.
      throw new AuthError('TOKEN_REVOKED', 'session no longer references a live user');
    }
    if (user.deletedAt !== null || user.status === 'banned' || user.status === 'suspended') {
      throw new AuthError('TOKEN_REVOKED', 'account is no longer eligible for refresh');
    }

    const accessToken = this.jwt.signAccessToken({
      userId: user.id,
      sessionId: rotated.sessionId,
      role: user.role,
      // The session's amr, never upgraded: a password-only session stays
      // password-only across refreshes (H-15).
      amr: rotated.amr,
    });
    const now = this.clock();
    const tokens: TokenPair = {
      accessToken,
      refreshToken: rotated.rawToken,
      accessTokenExpiresAt: new Date(now.getTime() + this.accessTtl * 1000).toISOString(),
      refreshTokenExpiresAt: rotated.expiresAt.toISOString(),
      tokenType: 'Bearer',
    };
    return { tokens };
  }

  async logout(rawRefreshToken: string): Promise<void> {
    await this.refresh.revoke(rawRefreshToken);
  }

  async startMfaEnrollment(userId: string, currentPassword: string): Promise<MfaSetupResponse> {
    const user = await this.requireLiveUser(userId);
    await this.reauthenticate(user, currentPassword);
    // The email labels the entry in the authenticator app
    // ("DankDash:jane@example.com"); MfaService is stateless about labels.
    const enrollment = await this.mfa.beginEnrollment({ userId, accountLabel: user.email });
    return {
      secretBase32: enrollment.secretBase32,
      otpauthUrl: enrollment.otpauthUrl,
      expiresAt: enrollment.expiresAt.toISOString(),
    };
  }

  /**
   * Activates the pending secret, then replaces the caller's session with a
   * fresh one that proved both factors. The old session family is revoked
   * so a password-only token cannot outlive the upgrade.
   */
  async confirmMfaEnrollment(
    principal: Pick<AuthenticatedUser, 'userId' | 'sessionId'>,
    code: string,
    ctx: AuthRequestContext = {},
  ): Promise<MfaConfirmResponse> {
    const user = await this.mfa.confirmEnrollment({
      userId: principal.userId,
      currentCode: code,
    });
    await this.refresh.revokeFamilyOfSession(principal.sessionId);
    const tokens = await this.issueTokens(user, ctx, AMR_PASSWORD_OTP);
    return { user: toUserSummary(user), tokens };
  }

  async verifyMfaCode(userId: string, code: string): Promise<void> {
    await this.mfa.verifyCode({ userId, code });
  }

  /** Requires the current code AND password; revokes every session after. */
  async disableMfa(userId: string, currentCode: string, currentPassword: string): Promise<void> {
    const user = await this.requireLiveUser(userId);
    await this.reauthenticate(user, currentPassword);
    await this.mfa.disable({ userId, currentCode });
    await this.refresh.revokeAllForUser(userId);
  }

  /**
   * 60s realtime handshake ticket for the caller's own session (contracts
   * doc). Carries the same sub/role/sid/amr; `aexp` is the caller's access
   * token expiry so realtime disconnects the socket when that token would
   * have lapsed.
   */
  issueSocketTicket(principal: AuthenticatedUser): SocketTicketResponse {
    const now = this.clock();
    const accessExpiresAt =
      principal.tokenExpiresAt ?? Math.floor(now.getTime() / 1000) + this.accessTtl;
    const { ticket, expiresAt } = this.jwt.signSocketTicket(
      {
        userId: principal.userId,
        sessionId: principal.sessionId,
        role: principal.role,
        amr: principal.amr ?? AMR_PASSWORD,
        accessExpiresAt,
      },
      now,
    );
    return { ticket, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Mints a short-lived access-token session for the Apple §10.4 checkout
   * hand-off. The one-time handoff token has already been verified and
   * atomically consumed by `CheckoutHandoffService.consume` before this is
   * called; here we only turn the resolved `userId` into a normal
   * `dankdash.app` access token so checkout-web can read the cart and place
   * the order on the user's behalf.
   *
   * Unlike login this mints NO refresh token and creates NO refresh-token
   * family: the checkout surface is a transient browser hop (minutes), not a
   * long-lived device session, so the single access token is the whole
   * credential and there is nothing to rotate. The `sid` is a fresh UUIDv7 —
   * `JwtAuthGuard` verifies the JWT without a DB session lookup, so an
   * unbacked session id is correct here.
   */
  async issueCheckoutSession(
    userId: string,
    amr: readonly AuthMethod[] = AMR_PASSWORD,
  ): Promise<CheckoutSession> {
    const user = await this.users.findById(userId);
    if (user === null) {
      throw new AuthError(
        'TOKEN_INVALID',
        'checkout hand-off references a user that no longer exists',
      );
    }
    if (user.deletedAt !== null || user.status === 'banned' || user.status === 'suspended') {
      throw new AuthError('TOKEN_INVALID', 'account is not eligible to check out');
    }
    const accessToken = this.jwt.signAccessToken({
      userId: user.id,
      sessionId: uuidv7(),
      role: user.role,
      // The issuing session's methods, carried in the hand-off claims (H-15):
      // an MFA session's privileged user keeps passing the MFA gate.
      amr,
    });
    return {
      accessToken,
      expiresInSeconds: this.accessTtl,
      role: user.role,
    };
  }

  private async requireLiveUser(userId: string): Promise<User> {
    const user = await this.users.findById(userId);
    if (user?.deletedAt !== null) throw new NotFoundError('User', userId);
    return user;
  }

  /**
   * Current-password re-authentication for MFA changes (L-5). Shares the
   * per-user `mfa` failure cap so a stolen access token cannot be used to
   * grind the password through these routes.
   */
  private async reauthenticate(user: User, currentPassword: string): Promise<void> {
    const scope = { kind: 'mfa', userId: user.id } as const;
    await this.limiter.assertNotLocked(scope);
    if (!(await this.verifyPasswordUniformly(currentPassword, user))) {
      await this.limiter.recordFailure(scope);
      throw new CurrentPasswordInvalidError();
    }
  }

  /**
   * One argon2 operation regardless of the account's state. A null user or
   * a non-argon2 sentinel (deleted accounts carry one) burns a hash of the
   * input instead of a verify, at the same cost, and returns false.
   */
  private async verifyPasswordUniformly(plaintext: string, user: User | null): Promise<boolean> {
    if (!user?.passwordHash.startsWith(ARGON2ID_PREFIX)) {
      await this.password.hash(plaintext);
      return false;
    }
    return this.password.verify(plaintext, user.passwordHash);
  }

  private async issueTokens(
    user: User,
    ctx: AuthRequestContext,
    amr: readonly AuthMethod[],
  ): Promise<TokenPair> {
    const issued = await this.refresh.issueOnLogin({
      userId: user.id,
      amr,
      ...(ctx.deviceId !== undefined ? { deviceId: ctx.deviceId } : {}),
      ...(ctx.ipAddress !== undefined ? { ipAddress: ctx.ipAddress } : {}),
      ...(ctx.userAgent !== undefined ? { userAgent: ctx.userAgent } : {}),
    });
    const accessToken = this.jwt.signAccessToken({
      userId: user.id,
      sessionId: issued.sessionId,
      role: user.role,
      amr: issued.amr,
    });
    const now = this.clock();
    await this.users.recordLogin(user.id, now);
    return {
      accessToken,
      refreshToken: issued.rawToken,
      accessTokenExpiresAt: new Date(now.getTime() + this.accessTtl * 1000).toISOString(),
      refreshTokenExpiresAt: issued.expiresAt.toISOString(),
      tokenType: 'Bearer',
    };
  }
}

const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const ARGON2ID_PREFIX = '$argon2id$';

function toUserSummary(user: User): UserSummary {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    status: user.status,
    kycVerified: user.kycVerifiedAt !== null,
    mfaEnabled: user.mfaEnabled,
    createdAt: user.createdAt.toISOString(),
  };
}

interface PgUniqueViolation {
  readonly code: '23505';
  readonly constraint?: string;
}

function isUniqueViolation(err: unknown): err is PgUniqueViolation {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown };
  return e.code === '23505';
}
