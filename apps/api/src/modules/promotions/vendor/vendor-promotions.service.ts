/**
 * Vendor write-side service for dispensary-scoped promo codes.
 *
 *   list()        — GET /v1/vendor/promotions. Every promo the dispensary
 *                   owns (active + inactive), newest first, each with its live
 *                   redemption count for the "used / cap" column.
 *   create()      — POST /v1/vendor/promotions. Pins scope='dispensary' and
 *                   the caller's dispensaryId; the code's global uniqueness
 *                   (citext) is pre-flighted so a collision is a typed 409
 *                   rather than a raw constraint error.
 *   patch()       — PATCH /v1/vendor/promotions/:id. Toggles `active`. Cross-
 *                   dispensary ids match zero rows → 404.
 *   deactivate()  — DELETE /v1/vendor/promotions/:id. Flips active=false; 204.
 *
 * Authorization is manager+ (owner/manager per-dispensary staff role) — a
 * budtender can browse the store but not run its promotions. The coarse JWT
 * role gate is on the controller (@Roles); the authoritative per-dispensary
 * gate is `assertManagerPlus` here, mirroring how vendor pricing changes are
 * meant to narrow in the service (vendor-listings.service.ts).
 *
 * Every op runs in a transaction under the `vendor` RLS scope for the
 * caller's dispensary (migration 0035), so the FORCEd policies on
 * `promo_codes` / `promo_redemptions` hide every other dispensary's rows.
 * `DbRlsScopeInterceptor` installs the same scope per request; `withScope`
 * re-states it through `withRlsScope` so the service is scoped on its own.
 * The repo's `WHERE dispensary_id = ?` stays the primary guard.
 */
import { withRlsScope, type Database } from '@dankdash/db';
import { maxDispensaryFundedDiscountCents } from '@dankdash/pricing';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import { projectPromo } from '../promo.mapper.js';
import type { VendorContext } from '../../listings/vendor/vendor-context.types.js';
import type {
  CreatePromoRequest,
  PatchPromoRequest,
  PromoListResponse,
  PromoResponse,
} from '../dto/index.js';
import type { PromotionsScopedRepos, PromotionsScopedReposFactory } from '../promotions-repos.js';

@Injectable()
export class VendorPromotionsService {
  constructor(
    private readonly db: Database,
    private readonly reposFor: PromotionsScopedReposFactory,
  ) {}

  async list(ctx: VendorContext): Promise<PromoListResponse> {
    assertManagerPlus(ctx);
    const promotions = await this.withScope(ctx, async ({ promoCodes, promoRedemptions }) => {
      const rows = await promoCodes.listForDispensary(ctx.dispensaryId);
      const counts = await promoRedemptions.countsForPromos(rows.map((r) => r.id));
      return rows.map((row) => projectPromo(row, counts.get(row.id) ?? 0));
    });
    return { promotions };
  }

  async create(ctx: VendorContext, body: CreatePromoRequest): Promise<PromoResponse> {
    assertManagerPlus(ctx);
    assertWithinDispensaryFundingCap(body);
    return this.withScope(ctx, async ({ promoCodes }) => {
      const existing = await promoCodes.findByCode(body.code);
      if (existing !== null) {
        throw new ConflictError('PROMO_CODE_TAKEN', 'A promo with this code already exists', {
          code: body.code,
        });
      }
      const row = await promoCodes.create({
        code: body.code,
        type: body.type,
        value: body.value,
        scope: 'dispensary',
        dispensaryId: ctx.dispensaryId,
        minSubtotalCents: body.minSubtotalCents,
        maxDiscountCents: body.maxDiscountCents ?? null,
        startsAt: new Date(body.startsAt),
        endsAt: body.endsAt == null ? null : new Date(body.endsAt),
        maxRedemptions: body.maxRedemptions ?? null,
        maxRedemptionsPerUser: body.maxRedemptionsPerUser,
        active: true,
        createdBy: ctx.userId,
      });
      // A freshly created promo has no redemptions yet.
      return projectPromo(row, 0);
    });
  }

  async patch(ctx: VendorContext, id: string, body: PatchPromoRequest): Promise<PromoResponse> {
    assertManagerPlus(ctx);
    return this.withScope(ctx, async ({ promoCodes, promoRedemptions }) => {
      const updated = await promoCodes.updateForDispensary(id, ctx.dispensaryId, {
        active: body.active,
      });
      if (updated === null) throw new NotFoundError('Promotion', id);
      const count = await promoRedemptions.countForPromo(updated.id);
      return projectPromo(updated, count);
    });
  }

  async deactivate(ctx: VendorContext, id: string): Promise<void> {
    assertManagerPlus(ctx);
    const updated = await this.withScope(ctx, ({ promoCodes }) =>
      promoCodes.updateForDispensary(id, ctx.dispensaryId, { active: false }),
    );
    if (updated === null) throw new NotFoundError('Promotion', id);
  }

  private withScope<T>(
    ctx: VendorContext,
    fn: (deps: PromotionsScopedRepos) => Promise<T>,
  ): Promise<T> {
    return withRlsScope({ kind: 'vendor', dispensaryId: ctx.dispensaryId }, () =>
      this.db.transaction((tx) => fn(this.reposFor(tx))),
    );
  }
}

/**
 * Promotions are a manager+ surface. `staffRole` is the caller's role at THIS
 * dispensary (from the VendorContextGuard), which is the authoritative gate;
 * a budtender is rejected here even though the coarse JWT-role gate on the
 * controller lets staff through.
 */
function assertManagerPlus(ctx: VendorContext): void {
  if (ctx.staffRole !== 'manager' && ctx.staffRole !== 'owner') {
    throw new ForbiddenError('Promotions require a manager or owner role', {
      dispensaryId: ctx.dispensaryId,
      staffRole: ctx.staffRole,
    });
  }
}

/**
 * Largest whole percent a dispensary can fund: 100% less the platform fee
 * (85% at the current 15% rate). Derived from the pricing package so a rate
 * change moves it automatically.
 */
const MAX_DISPENSARY_FUNDED_PERCENT = Math.floor(maxDispensaryFundedDiscountCents(10_000) / 100);

/**
 * A vendor promo is dispensary-funded, and the dispensary's settlement share
 * is `subtotal - platform fee - discount`. A code that can push that below
 * zero is refused at creation (H-13); evaluation applies the same cap per
 * cart as the backstop.
 *   - percent: at most MAX_DISPENSARY_FUNDED_PERCENT.
 *   - fixed_amount: the minimum subtotal must be large enough that the fixed
 *     discount fits under the cap on the smallest qualifying cart.
 */
function assertWithinDispensaryFundingCap(body: CreatePromoRequest): void {
  if (body.type === 'percent' && body.value > MAX_DISPENSARY_FUNDED_PERCENT) {
    throw new ValidationError(
      `a dispensary-funded percent promo may not exceed ${String(MAX_DISPENSARY_FUNDED_PERCENT)}%`,
      { field: 'value', maxPercent: MAX_DISPENSARY_FUNDED_PERCENT },
    );
  }
  if (
    body.type === 'fixed_amount' &&
    body.value > maxDispensaryFundedDiscountCents(body.minSubtotalCents)
  ) {
    throw new ValidationError(
      'the minimum subtotal is too low for this fixed discount: the discount may not exceed the ' +
        'minimum subtotal less the platform fee',
      {
        field: 'minSubtotalCents',
        valueCents: body.value,
        maxDiscountForMinSubtotalCents: maxDispensaryFundedDiscountCents(body.minSubtotalCents),
      },
    );
  }
}
