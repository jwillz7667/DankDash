/**
 * Access-token revocation (M-6).
 *
 * Access tokens are stateless JWTs, so before this service a logout, a
 * detected refresh reuse, a password reset or an MFA disable left every
 * already-issued access token valid until `exp`. JwtAuthGuard now asks
 * `isRevoked(sid, userId)` on every authenticated request.
 *
 * Lookup path:
 *   1. Redis cache `auth:sid:<sid>` → 'r' (revoked) or 'a' (active).
 *   2. Miss → `sessions` row by id. Revoked, or owned by a different user
 *      than the token's `sub`, counts as revoked. The answer is cached:
 *      'a' for {@link ACTIVE_CACHE_TTL_SECONDS} (bounds how stale a
 *      revocation done outside this service can be), 'r' for the longest
 *      access-token lifetime.
 *   3. No row: not revoked. Every token we mint for a login or refresh is
 *      backed by a row; the only unbacked `sid`s are checkout hand-off
 *      sessions, which are minted for a few minutes and have nothing to
 *      revoke. A forged sid needs the signing key.
 *
 * Revoking through `markRevoked` writes 'r' immediately (no TTL lag) and
 * publishes a `session_revoked` control message so the realtime service
 * disconnects sockets opened with those sessions.
 *
 * Failure policy: a Redis error falls through to Postgres (logged). A
 * Postgres error propagates and the request fails, i.e. fail closed.
 */
import { publishRealtimeControl } from '@dankdash/realtime-events';
import { Injectable, Logger } from '@nestjs/common';
import type { SessionsRepository } from '@dankdash/db';
import type { Redis } from 'ioredis';

export const ACTIVE_CACHE_TTL_SECONDS = 15;

const KEY_PREFIX = 'auth:sid:';
const REVOKED = 'r';
const ACTIVE = 'a';

export interface SessionRevocationConfig {
  /** Longest access-token lifetime; revoked markers live this long (+60s). */
  readonly accessTtlSeconds: number;
}

type RevocationRedis = Pick<Redis, 'get' | 'set' | 'publish'> & {
  pipeline(): ReturnType<Redis['pipeline']>;
};

@Injectable()
export class SessionRevocationService {
  private readonly logger = new Logger(SessionRevocationService.name);
  private readonly revokedTtlSeconds: number;

  constructor(
    private readonly sessions: Pick<SessionsRepository, 'findRevocationState'>,
    private readonly redis: RevocationRedis,
    config: SessionRevocationConfig,
  ) {
    this.revokedTtlSeconds = config.accessTtlSeconds + 60;
  }

  async isRevoked(sessionId: string, userId: string): Promise<boolean> {
    const key = KEY_PREFIX + sessionId;
    try {
      const cached = await this.redis.get(key);
      if (cached === REVOKED) return true;
      if (cached === ACTIVE) return false;
    } catch (err) {
      this.logger.warn(
        `revocation cache read failed; falling back to postgres: ${errorMessage(err)}`,
      );
    }

    const state = await this.sessions.findRevocationState(sessionId);
    const revoked = state !== null && (state.revoked || state.userId !== userId);
    if (state !== null) {
      try {
        await this.redis.set(
          key,
          revoked ? REVOKED : ACTIVE,
          'EX',
          revoked ? this.revokedTtlSeconds : ACTIVE_CACHE_TTL_SECONDS,
        );
      } catch (err) {
        this.logger.warn(`revocation cache write failed: ${errorMessage(err)}`);
      }
    }
    return revoked;
  }

  /**
   * Records sessions the DB has just revoked: cache markers first (the HTTP
   * side is then immediate), then the realtime eviction broadcast. Never
   * throws: the DB revocation is the source of truth and has already
   * committed; a cache miss here only means the 15s active TTL applies.
   */
  async markRevoked(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    try {
      const pipeline = this.redis.pipeline();
      for (const id of sessionIds) {
        pipeline.set(KEY_PREFIX + id, REVOKED, 'EX', this.revokedTtlSeconds);
      }
      await pipeline.exec();
    } catch (err) {
      this.logger.error(
        `failed to write revocation markers for ${String(sessionIds.length)} session(s): ${errorMessage(err)}`,
      );
    }
    try {
      for (let i = 0; i < sessionIds.length; i += 500) {
        await publishRealtimeControl(this.redis, {
          type: 'session_revoked',
          sessionIds: sessionIds.slice(i, i + 500),
        });
      }
    } catch (err) {
      this.logger.error(`failed to publish realtime session eviction: ${errorMessage(err)}`);
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
