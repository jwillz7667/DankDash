/**
 * Shared adapters between the `promo_codes` DB row, the pure
 * `@dankdash/promotions` domain shape, and the typed `PromoError` wire family.
 * Used by the cart apply endpoint, the checkout re-validation, and (for the
 * error mapping) anywhere a rejection reason must become an HTTP error.
 */
import { PromoError, type ErrorDetails } from '@dankdash/types';
import type { PromoResponse } from './dto/index.js';
import type { PromoCode } from '@dankdash/db';
import type { PromoDefinition, PromoRejectionReason } from '@dankdash/promotions';

/** Project a persisted promo row onto the pure evaluator's input shape. */
export function promoRowToDefinition(row: PromoCode): PromoDefinition {
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    value: row.value,
    scope: row.scope,
    dispensaryId: row.dispensaryId,
    minSubtotalCents: row.minSubtotalCents,
    maxDiscountCents: row.maxDiscountCents,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    maxRedemptions: row.maxRedemptions,
    maxRedemptionsPerUser: row.maxRedemptionsPerUser,
    active: row.active,
  };
}

type PromoErrorCode = ConstructorParameters<typeof PromoError>[0];

/**
 * Rejection reasons a code holder can act on are reported precisely (cart
 * minimum, redemption caps). Everything that would tell "this code exists but
 * is not usable here" apart from "no such code" (inactive, not started,
 * expired, another dispensary's code, not applicable to this cart) collapses
 * into the same `PROMO_NOT_FOUND` response the unknown-code path returns, so
 * the apply endpoint is not a promo-code existence oracle (L-7).
 */
const NOT_VALID = { code: 'PROMO_NOT_FOUND', message: 'This promo code is not valid' } as const;

const REASON_TO_ERROR = {
  inactive: NOT_VALID,
  not_started: NOT_VALID,
  expired: NOT_VALID,
  wrong_dispensary: NOT_VALID,
  not_applicable: NOT_VALID,
  min_subtotal: {
    code: 'PROMO_MIN_SUBTOTAL',
    message: 'Your cart does not meet the minimum for this promo code',
  },
  exhausted: {
    code: 'PROMO_EXHAUSTED',
    message: 'This promo code has reached its redemption limit',
  },
  already_used: { code: 'PROMO_ALREADY_USED', message: 'You have already used this promo code' },
} as const satisfies Record<
  PromoRejectionReason,
  { readonly code: PromoErrorCode; readonly message: string }
>;

/** The error for an unknown code; identical to a structurally unusable one. */
export function promoNotValidError(details: ErrorDetails = {}): PromoError {
  return new PromoError(NOT_VALID.code, NOT_VALID.message, details);
}

/** Project a promo row + its live redemption count onto the wire shape. */
export function projectPromo(row: PromoCode, redemptionCount: number): PromoResponse {
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    value: row.value,
    scope: row.scope,
    dispensaryId: row.dispensaryId,
    minSubtotalCents: row.minSubtotalCents,
    maxDiscountCents: row.maxDiscountCents,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt === null ? null : row.endsAt.toISOString(),
    maxRedemptions: row.maxRedemptions,
    maxRedemptionsPerUser: row.maxRedemptionsPerUser,
    active: row.active,
    redemptionCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Map a pure rejection reason to the typed 422 `PromoError` for the wire. */
export function promoErrorForReason(
  reason: PromoRejectionReason,
  details: ErrorDetails = {},
): PromoError {
  const mapped = REASON_TO_ERROR[reason];
  return new PromoError(mapped.code, mapped.message, details);
}
