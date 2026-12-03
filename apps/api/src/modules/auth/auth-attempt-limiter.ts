/**
 * Per-account failure caps for credentials (H-16, L-5).
 *
 * IP and request-rate limits throttle a client; this throttles an ACCOUNT.
 * Two scopes, each a fixed window over the shared RateLimitStore (Redis in
 * production, in-memory under NODE_ENV=test):
 *
 *   login:<normalized email>  — wrong passwords. Keyed by email, not user id,
 *                               so an unknown address is throttled exactly
 *                               like a real one and the lock is not an
 *                               account-existence oracle.
 *   mfa:<user id>             — wrong TOTP codes and wrong current-password
 *                               re-authentication on the MFA routes.
 *
 * After {@link MAX_FAILURES} failures inside {@link WINDOW_MS} further
 * attempts are refused with 429 until the window ends, before any argon2 or
 * TOTP work happens. A success clears the scope.
 */
import { createHash } from 'node:crypto';
import { RateLimitError } from '@dankdash/types';
import { Inject, Injectable } from '@nestjs/common';
import { normalizeEmail } from '../../common/email.js';
import { RATE_LIMIT_STORE, type RateLimitStore } from '../../common/rate-limit/rate-limit-store.js';

export const MAX_FAILURES = 5;
export const WINDOW_MS = 15 * 60 * 1000;

export type AttemptScope =
  | { readonly kind: 'login'; readonly email: string }
  | { readonly kind: 'mfa'; readonly userId: string };

function keyFor(scope: AttemptScope): string {
  const raw = scope.kind === 'login' ? normalizeEmail(scope.email) : scope.userId;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return `authfail:${scope.kind}:${digest}`;
}

@Injectable()
export class AuthAttemptLimiter {
  constructor(@Inject(RATE_LIMIT_STORE) private readonly store: RateLimitStore) {}

  /** Throws 429 when the scope is locked. Does not count anything. */
  async assertNotLocked(scope: AttemptScope): Promise<void> {
    const state = await this.store.peek(keyFor(scope));
    if (state.count >= MAX_FAILURES) {
      throw new RateLimitError('too many failed attempts; try again later', {
        policy: scope.kind === 'login' ? 'auth-login-account' : 'auth-mfa-account',
        retryAfterMs: state.resetMs,
      });
    }
  }

  async recordFailure(scope: AttemptScope): Promise<void> {
    await this.store.hit(keyFor(scope), WINDOW_MS);
  }

  async recordSuccess(scope: AttemptScope): Promise<void> {
    await this.store.clear(keyFor(scope));
  }
}
