/**
 * Vendor cancel of an accepted order (audit 2026-12-02 H-12).
 *
 *   POST /v1/vendor/orders/:id/cancel  body { reason }  → STORE_CANCEL
 *
 * The machine allows STORE_CANCEL from `accepted`, `prepping`,
 * `ready_for_pickup` and `awaiting_driver` — every state after the vendor
 * took the order and before a driver holds it. (A `placed` order is
 * rejected with VENDOR_REJECT instead; once a driver is assigned the
 * driver cancel / return routes own the exit.)
 *
 * One transaction:
 *   1. STORE_CANCEL through the transition chokepoint (row lock, authz:
 *      the vendor must own the order, machine edge, append-only event +
 *      history rows, `canceled_by` / `cancel_reason` on the row).
 *   2. Expire any live dispatch offer for the order so no driver can
 *      accept a canceled job from a stale card.
 *   3. Restore the order's stock, one-shot per order through the
 *      restoration ledger.
 * The `OrderTransitionedEvent` is emitted after commit.
 */
import {
  type Database,
  type DispatchOffersRepository,
  type OrderInventoryRestorationsRepository,
} from '@dankdash/db';
import { Injectable } from '@nestjs/common';
import { OrderTransitionService, type TransitionResult } from './order-transition.service.js';

export interface VendorOrderCancelScopedRepos {
  readonly dispatchOffers: DispatchOffersRepository;
  readonly inventory: OrderInventoryRestorationsRepository;
}

export type VendorOrderCancelScopedReposFactory = (db: Database) => VendorOrderCancelScopedRepos;

export interface VendorCancelActor {
  readonly userId: string;
  readonly dispensaryId: string;
}

@Injectable()
export class VendorOrderCancelService {
  constructor(
    private readonly db: Database,
    private readonly reposFor: VendorOrderCancelScopedReposFactory,
    private readonly transitions: OrderTransitionService,
  ) {}

  async cancel(
    actor: VendorCancelActor,
    orderId: string,
    reason: string,
    now: Date = new Date(),
  ): Promise<TransitionResult> {
    const outcome = await this.db.transaction(async (tx) => {
      const repos = this.reposFor(tx);
      const transition = await this.transitions.transitionWithinTx(
        {
          orderId,
          event: 'STORE_CANCEL',
          actor: { userId: actor.userId, role: 'vendor', dispensaryId: actor.dispensaryId },
          reason,
          payload: { reason },
          patch: { canceledBy: actor.userId, cancelReason: reason },
        },
        tx,
      );
      await repos.dispatchOffers.expireAllActiveForOrder(orderId, now);
      await repos.inventory.restoreForOrder(orderId, 'canceled');
      return transition;
    });
    this.transitions.emitDeferred(outcome.deferredEvent);
    return outcome.result;
  }
}
