/**
 * Canonical email normalization shared by every request DTO that accepts an
 * email AND by the RateLimitGuard's `email-from-body` tracker (H-16).
 *
 * The guard runs before the Zod pipe, so it sees the raw body. If it
 * normalized differently from the DTO, `' victim@x.com'`, `'VICTIM@x.com'` or
 * a full-width variant would each get a fresh rate-limit bucket while all of
 * them resolve to the same account. One function, used in both places, makes
 * the bucket key and the account lookup agree by construction.
 *
 * Order: trim, then Unicode NFKC (folds compatibility forms such as
 * full-width letters onto ASCII), then lower-case.
 */
import { z } from 'zod';

export function normalizeEmail(raw: string): string {
  return raw.trim().normalize('NFKC').toLowerCase();
}

/** Request-side email field: normalized first, then validated. */
export const NormalizedEmailSchema = z
  .string()
  .transform(normalizeEmail)
  .pipe(z.string().email().max(254));
