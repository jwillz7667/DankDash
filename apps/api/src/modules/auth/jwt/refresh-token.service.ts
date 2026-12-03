/**
 * Refresh-token issuer + rotator with OWASP-style reuse detection.
 *
 * Lifecycle:
 *
 *   issueOnLogin → creates a new session row whose `family_id` equals its
 *                   own session id (root of the family). Returns the opaque
 *                   token string (only ever held in memory + the client's
 *                   secure storage; the DB stores only its SHA-256 hash).
 *
 *   rotate       → looks the incoming hash up:
 *                   * not found            → AuthError TOKEN_INVALID
 *                   * revokedAt is set     → AuthError TOKEN_REVOKED
 *                   * expiresAt < now      → AuthError TOKEN_EXPIRED
 *                   * rotatedAt is set     → REUSE: revoke entire family,
 *                                            AuthError TOKEN_REVOKED with
 *                                            `reuse_detected: true` detail
 *                   * else                 → atomically issue successor,
 *                                            stamp predecessor.rotated_to.
 *                                            Losing a concurrent rotation of
 *                                            the same token is ALSO reuse
 *                                            (L-6): family revoked, 401.
 *                 The successor inherits the predecessor's `amr`, so refresh
 *                 never upgrades or drops the second factor (H-15).
 *
 *   revoke       → logout: revokes the presented token's whole family
 *   revokeAllForUser → revokes every active session for a user
 *
 * Every revocation is reported to SessionRevocationService so access
 * tokens bound to the revoked sessions stop working at once (M-6).
 *
 * Reuse detection is the defence against refresh-token theft: even if an
 * attacker exfiltrates one valid token, the moment the *legitimate* client
 * uses it again the entire chain blows up and both attacker and user are
 * forced through fresh authentication.
 */
import { createHash, randomBytes } from 'node:crypto';
import { type SessionsRepository } from '@dankdash/db';
import { AuthError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import { uuidv7 } from 'uuidv7';
import { AMR_PASSWORD, parseAmr, type AuthMethod } from '../auth-methods.js';
import type { SessionRevocationService } from './session-revocation.service.js';

export interface RefreshTokenServiceConfig {
  readonly refreshTtlSeconds: number;
  /**
   * Source of randomness for refresh tokens. Defaults to `crypto.randomBytes`;
   * exposed for tests that need deterministic output (never for production).
   */
  readonly rng?: (size: number) => Buffer;
  readonly clock?: () => Date;
}

export interface IssueRefreshTokenInput {
  readonly userId: string;
  /** Authentication methods this login proved. Defaults to ['pwd']. */
  readonly amr?: readonly AuthMethod[];
  readonly deviceId?: string;
  readonly deviceFingerprint?: Record<string, unknown>;
  readonly ipAddress?: string;
  readonly userAgent?: string;
}

export interface RotateRefreshTokenInput {
  readonly rawToken: string;
  readonly deviceId?: string;
  readonly deviceFingerprint?: Record<string, unknown>;
  readonly ipAddress?: string;
  readonly userAgent?: string;
}

export interface IssuedRefreshToken {
  readonly rawToken: string;
  readonly sessionId: string;
  readonly familyId: string;
  readonly userId: string;
  readonly expiresAt: Date;
  readonly amr: readonly AuthMethod[];
}

/** The slice of SessionRevocationService this service reports to. */
export type RevocationSink = Pick<SessionRevocationService, 'markRevoked'>;

const REFRESH_TOKEN_BYTES = 32;

@Injectable()
export class RefreshTokenService {
  private readonly ttl: number;
  private readonly rng: (size: number) => Buffer;
  private readonly clock: () => Date;

  constructor(
    private readonly sessions: SessionsRepository,
    config: RefreshTokenServiceConfig,
    private readonly revocation: RevocationSink = { markRevoked: () => Promise.resolve() },
  ) {
    this.ttl = config.refreshTtlSeconds;
    this.rng = config.rng ?? randomBytes;
    this.clock = config.clock ?? ((): Date => new Date());
  }

  async issueOnLogin(input: IssueRefreshTokenInput): Promise<IssuedRefreshToken> {
    const rawToken = this.mintToken();
    const hash = hashToken(rawToken);
    const now = this.clock();
    const expiresAt = new Date(now.getTime() + this.ttl * 1000);
    const sessionId = uuidv7();
    const created = await this.sessions.create({
      id: sessionId,
      userId: input.userId,
      familyId: sessionId,
      refreshTokenHash: hash,
      ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
      ...(input.deviceFingerprint !== undefined
        ? { deviceFingerprint: input.deviceFingerprint }
        : {}),
      ...(input.ipAddress !== undefined ? { ipAddress: input.ipAddress } : {}),
      ...(input.userAgent !== undefined ? { userAgent: input.userAgent } : {}),
      expiresAt,
      amr: [...(input.amr ?? AMR_PASSWORD)],
    });
    return {
      rawToken,
      sessionId: created.id,
      familyId: created.familyId,
      userId: created.userId,
      expiresAt: created.expiresAt,
      amr: parseAmr(created.amr),
    };
  }

  async rotate(input: RotateRefreshTokenInput): Promise<IssuedRefreshToken> {
    const hash = hashToken(input.rawToken);
    const existing = await this.sessions.findByRefreshTokenHash(hash);
    if (existing === null) {
      throw new AuthError('TOKEN_INVALID', 'refresh token not recognised');
    }
    if (existing.revokedAt !== null) {
      throw new AuthError('TOKEN_REVOKED', 'refresh token has been revoked');
    }
    const now = this.clock();
    if (existing.expiresAt.getTime() < now.getTime()) {
      throw new AuthError('TOKEN_EXPIRED', 'refresh token has expired');
    }
    if (existing.rotatedAt !== null) {
      // Token reuse: the legitimate client (or an attacker) is presenting
      // a token we've already rotated. Burn the whole family — even if the
      // attacker still holds the most recent token, it's about to be gone.
      return this.reuseDetected(existing.familyId);
    }

    const successorRawToken = this.mintToken();
    const successorHash = hashToken(successorRawToken);
    const successorId = uuidv7();
    const expiresAt = new Date(now.getTime() + this.ttl * 1000);
    const successor = await this.sessions.rotate({
      predecessorId: existing.id,
      successor: {
        id: successorId,
        userId: existing.userId,
        familyId: existing.familyId,
        refreshTokenHash: successorHash,
        ...(input.deviceId !== undefined
          ? { deviceId: input.deviceId }
          : existing.deviceId !== null
            ? { deviceId: existing.deviceId }
            : {}),
        ...(input.deviceFingerprint !== undefined
          ? { deviceFingerprint: input.deviceFingerprint }
          : {}),
        ...(input.ipAddress !== undefined ? { ipAddress: input.ipAddress } : {}),
        ...(input.userAgent !== undefined ? { userAgent: input.userAgent } : {}),
        expiresAt,
        amr: [...parseAmr(existing.amr)],
      },
    });
    if (successor === null) {
      // Lost a concurrent rotation of the same token: someone else already
      // rotated it a moment ago. Two holders of one refresh token is exactly
      // what reuse detection exists for (L-6).
      return this.reuseDetected(existing.familyId);
    }
    return {
      rawToken: successorRawToken,
      sessionId: successor.id,
      familyId: successor.familyId,
      userId: successor.userId,
      expiresAt: successor.expiresAt,
      amr: parseAmr(successor.amr),
    };
  }

  /**
   * Logout. Revokes every session in the presented token's family (one
   * family = one login on one device), so the access token minted alongside
   * any member of the chain stops working too. Idempotent; an unknown token
   * is silently accepted (no oracle).
   */
  async revoke(rawToken: string): Promise<void> {
    const hash = hashToken(rawToken);
    const existing = await this.sessions.findByRefreshTokenHash(hash);
    if (existing === null) return;
    await this.revokeFamilyById(existing.familyId);
  }

  /** Revokes the family a session belongs to (e.g. superseded by MFA confirm). */
  async revokeFamilyOfSession(sessionId: string): Promise<void> {
    const session = await this.sessions.findById(sessionId);
    if (session === null) return;
    await this.revokeFamilyById(session.familyId);
  }

  async revokeAllForUser(userId: string): Promise<void> {
    const ids = await this.sessions.revokeAllForUser(userId);
    await this.revocation.markRevoked(ids);
  }

  private async revokeFamilyById(familyId: string): Promise<void> {
    await this.sessions.revokeFamily(familyId);
    await this.revocation.markRevoked(await this.sessions.listIdsForFamily(familyId));
  }

  private async reuseDetected(familyId: string): Promise<never> {
    await this.revokeFamilyById(familyId);
    // Internal identifiers (family id, counts) stay in the log via the
    // filter's err field; the client only learns that reuse was detected.
    throw new AuthError('TOKEN_REVOKED', 'refresh token reused — session family revoked', {
      reuse_detected: true,
    });
  }

  private mintToken(): string {
    return this.rng(REFRESH_TOKEN_BYTES).toString('base64url');
  }
}

export function hashToken(rawToken: string): Buffer {
  return createHash('sha256').update(rawToken, 'utf8').digest();
}
