/**
 * DisputesService — the order-dispute / support loop.
 *
 *   openDispute (customer) — reports a problem on a delivered order within
 *     {@link DISPUTE_WINDOW_HOURS}. Inside one tx it fires the order's
 *     `DISPUTE_OPENED` transition (delivered → disputed) through the order
 *     transition chokepoint AND inserts the `order_disputes` row, so the
 *     audit trail can never disagree with the dispute record. The order row
 *     lock the transition takes also serialises double-opens: a second
 *     concurrent report sees `disputed` and fails the machine guard.
 *
 *   resolveDispute (vendor/admin) — closes an open dispute two ways:
 *     • refund     → delegates to the EXISTING refund flow
 *       (`RefundsService.initiate`), then marks the dispute `resolved_refund`
 *       and links the created refund. The order returns to `delivered` via
 *       `DISPUTE_RESOLVED` with `stampTimestamp: false` so the original
 *       `delivered_at` (and therefore payout windows) is preserved.
 *     • no_action  → records a `resolved_no_action` decision; a note is
 *       required.
 *
 * Refund ordering (M-7): the refund row is created INSIDE the resolve
 * transaction, after the order transition (which locks the order row) and
 * before the dispute row is resolved. A concurrent second resolve blocks on
 * the order lock and then fails the machine guard (the order is back to
 * `delivered`), so its transaction — and the refund row it would have
 * created — rolls back: a lost race leaves no orphan refund. Refund
 * validation (settled payment, refund budget, manager+ role) runs under the
 * payment row lock in the same transaction, so a rejected refund leaves the
 * dispute open. The provider call happens after commit, through the same
 * finalize path as every other refund; refunds above the auto-approve limit
 * wait for an admin exactly like vendor-initiated ones. If the provider call
 * fails, the dispute stays resolved, the refund row is marked `failed`, and
 * the error is returned to the caller so the vendor can re-issue it.
 */
import {
  type Database,
  type OrderDispute,
  type OrderDisputesRepository,
  type OrdersRepository,
} from '@dankdash/db';
import { DisputeError, NotFoundError, RepositoryError } from '@dankdash/types';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DRIZZLE_DB } from '../../infrastructure/drizzle.module.js';
import {
  OrderTransitionService,
  type OrderTransitionActor,
} from '../orders/order-transition.service.js';
import { RefundsService, type PendingRefund } from '../payments/refunds.service.js';
import {
  DISPUTE_OPENED_EVENT,
  DISPUTE_RESOLVED_EVENT,
  DisputeOpenedEvent,
  DisputeResolvedEvent,
} from './dispute.events.js';
import { projectDispute, projectVendorDisputeSummary } from './dispute.projection.js';
import { DISPUTE_WINDOW_HOURS } from './dto/index.js';
import type {
  DisputeResponse,
  ListVendorDisputesQuery,
  OpenDisputeRequest,
  ResolveDisputeRequest,
  VendorDisputeListResponse,
} from './dto/index.js';
import type { VendorContext } from '../listings/vendor/vendor-context.types.js';

const WINDOW_MS = DISPUTE_WINDOW_HOURS * 60 * 60 * 1000;

export interface DisputeScopedRepos {
  readonly disputes: OrderDisputesRepository;
}
export type DisputeScopedReposFactory = (db: Database) => DisputeScopedRepos;

interface DisputeCursor {
  readonly createdAt: Date;
  readonly id: string;
}

@Injectable()
export class DisputesService {
  private readonly logger = new Logger(DisputesService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: Database,
    private readonly orders: OrdersRepository,
    private readonly disputes: OrderDisputesRepository,
    private readonly scopedReposFor: DisputeScopedReposFactory,
    private readonly transitions: OrderTransitionService,
    private readonly refunds: RefundsService,
    private readonly events: EventEmitter2,
  ) {}

  async openDispute(
    userId: string,
    orderId: string,
    body: OpenDisputeRequest,
    now: Date = new Date(),
  ): Promise<DisputeResponse> {
    const order = await this.orders.findByIdForUser(orderId, userId);
    if (order === null) {
      throw new NotFoundError('order', orderId);
    }
    if (order.status !== 'delivered') {
      throw new DisputeError(
        'DISPUTE_ORDER_NOT_ELIGIBLE',
        `only a delivered order can be disputed; order is '${order.status}'`,
        { orderId, status: order.status },
      );
    }
    if (order.deliveredAt === null || now.getTime() - order.deliveredAt.getTime() > WINDOW_MS) {
      throw new DisputeError(
        'DISPUTE_WINDOW_CLOSED',
        `disputes must be opened within ${DISPUTE_WINDOW_HOURS}h of delivery`,
        { orderId, deliveredAt: order.deliveredAt?.toISOString() ?? null },
      );
    }
    const existing = await this.disputes.findByOrderId(orderId);
    if (existing !== null) {
      throw new DisputeError('DISPUTE_ALREADY_EXISTS', 'this order already has a dispute on file', {
        orderId,
        disputeId: existing.id,
      });
    }

    const outcome = await this.db.transaction(async (tx) => {
      const scoped = this.scopedReposFor(tx);
      const { deferredEvent } = await this.transitions.transitionWithinTx(
        {
          orderId,
          event: 'DISPUTE_OPENED',
          actor: { userId, role: 'customer' },
          reason: `customer reported an issue (${body.category})`,
          payload: { category: body.category },
        },
        tx,
      );
      const dispute = await scoped.disputes.create({
        orderId,
        dispensaryId: order.dispensaryId,
        openedByUserId: userId,
        category: body.category,
        description: body.description,
        status: 'open',
      });
      return { dispute, deferredEvent };
    });

    this.transitions.emitDeferred(outcome.deferredEvent);
    this.emit(
      DISPUTE_OPENED_EVENT,
      new DisputeOpenedEvent({
        disputeId: outcome.dispute.id,
        orderId,
        dispensaryId: order.dispensaryId,
        shortCode: order.shortCode,
        category: body.category,
        occurredAt: now,
      }),
      orderId,
    );
    return projectDispute(outcome.dispute);
  }

  async getDisputeForUser(userId: string, orderId: string): Promise<DisputeResponse> {
    const order = await this.orders.findByIdForUser(orderId, userId);
    if (order === null) {
      throw new NotFoundError('order', orderId);
    }
    const dispute = await this.disputes.findByOrderId(orderId);
    if (dispute === null) {
      throw new DisputeError('DISPUTE_NOT_FOUND', 'no dispute on file for this order', { orderId });
    }
    return projectDispute(dispute);
  }

  async getDisputeForDispensary(dispensaryId: string, orderId: string): Promise<DisputeResponse> {
    const dispute = await this.disputes.findByOrderId(orderId);
    // Cross-dispensary probe resistance: an id from another tenant reads the
    // same as a genuine miss.
    if (dispute?.dispensaryId !== dispensaryId) {
      throw new DisputeError('DISPUTE_NOT_FOUND', 'no dispute on file for this order', { orderId });
    }
    return projectDispute(dispute);
  }

  async listForDispensary(
    dispensaryId: string,
    query: ListVendorDisputesQuery,
  ): Promise<VendorDisputeListResponse> {
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor);
    if (query.cursor !== undefined && cursor === null) {
      throw new DisputeError('DISPUTE_NOT_FOUND', 'invalid dispute cursor', {
        cursor: query.cursor,
      });
    }
    const rows = await this.disputes.listForDispensary({
      dispensaryId,
      status: query.status ?? null,
      limit: query.limit,
      cursor,
    });
    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page.at(-1);
    const nextCursor =
      hasMore && last !== undefined
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null;
    return { disputes: page.map(projectVendorDisputeSummary), nextCursor };
  }

  async resolveDispute(
    ctx: VendorContext,
    orderId: string,
    body: ResolveDisputeRequest,
    now: Date = new Date(),
  ): Promise<DisputeResponse> {
    const dispute = await this.disputes.findByOrderId(orderId);
    if (dispute?.dispensaryId !== ctx.dispensaryId) {
      throw new DisputeError('DISPUTE_NOT_FOUND', 'no dispute on file for this order', { orderId });
    }
    if (dispute.status !== 'open') {
      throw new DisputeError('DISPUTE_ALREADY_RESOLVED', `dispute is already ${dispute.status}`, {
        orderId,
        status: dispute.status,
      });
    }

    const actor: OrderTransitionActor = {
      role: 'vendor',
      userId: ctx.userId,
      dispensaryId: ctx.dispensaryId,
    };

    if (body.resolution === 'no_action') {
      const note = body.resolutionNote;
      if (note === undefined) {
        throw new DisputeError(
          'DISPUTE_RESOLUTION_NOTE_REQUIRED',
          'a resolution note is required when closing a dispute with no action',
          { orderId },
        );
      }
      const resolved = await this.applyResolution(orderId, actor, {
        status: 'resolved_no_action',
        resolutionNote: note,
        resolvedByUserId: ctx.userId,
        resolvedAt: now,
      });
      this.emitResolved(resolved.orderId, dispute.id, resolved.userIdForOrder, {
        resolution: 'no_action',
        refundAmountCents: null,
        note,
        occurredAt: now,
      });
      return projectDispute(resolved.dispute);
    }

    // Refund path — the refund row is created inside the resolve transaction
    // (see the file header for the ordering rationale), finalized after.
    const order = await this.orders.findById(orderId);
    if (order === null) {
      throw new RepositoryError(`DisputesService.resolveDispute: order ${orderId} missing`);
    }
    const amountCents = body.refundAmountCents ?? order.totalCents;
    const resolved = await this.applyResolution(
      orderId,
      actor,
      {
        status: 'resolved_refund',
        resolutionNote: body.resolutionNote ?? null,
        resolvedByUserId: ctx.userId,
        resolvedAt: now,
      },
      (tx) =>
        this.refunds.createPendingRefundInTx(tx, ctx, order, {
          amountCents,
          reasonCode: `dispute_${dispute.category}`,
          reasonNotes:
            body.resolutionNote ?? `Order dispute (${dispute.category}) resolved with refund.`,
        }),
    );
    const pending = resolved.pendingRefund;
    if (pending !== null && !pending.requiresAdminApproval) {
      await this.refunds.finalizeAndNotify(pending.refund.id);
    }
    this.emitResolved(resolved.orderId, dispute.id, resolved.userIdForOrder, {
      resolution: 'refund',
      refundAmountCents: amountCents,
      note: body.resolutionNote ?? null,
      occurredAt: now,
    });
    return projectDispute(resolved.dispute);
  }

  /**
   * Shared resolve tx: fires `DISPUTE_RESOLVED` (disputed → delivered,
   * preserving `delivered_at`) and applies the dispute resolution patch in
   * one transaction, then emits the deferred order event post-commit.
   */
  private async applyResolution(
    orderId: string,
    actor: OrderTransitionActor,
    patch: {
      readonly status: 'resolved_refund' | 'resolved_no_action';
      readonly resolutionNote: string | null;
      readonly resolvedByUserId: string;
      readonly resolvedAt: Date;
    },
    createRefund?: (tx: Database) => Promise<PendingRefund>,
  ): Promise<{
    readonly dispute: OrderDispute;
    readonly orderId: string;
    readonly userIdForOrder: string;
    readonly pendingRefund: PendingRefund | null;
  }> {
    const outcome = await this.db.transaction(async (tx) => {
      const scoped = this.scopedReposFor(tx);
      const { result, deferredEvent } = await this.transitions.transitionWithinTx(
        {
          orderId,
          event: 'DISPUTE_RESOLVED',
          actor,
          reason:
            patch.status === 'resolved_refund'
              ? 'dispute resolved with refund'
              : 'dispute resolved with no action',
          stampTimestamp: false,
        },
        tx,
      );
      const pendingRefund = createRefund === undefined ? null : await createRefund(tx);
      const resolved = await scoped.disputes.resolve(orderId, {
        ...patch,
        resolutionRefundId: pendingRefund?.refund.id ?? null,
      });
      if (resolved === null) {
        // The order transition succeeded (order was `disputed`) but the
        // dispute row was not `open` — the two are written together, so this
        // is only reachable under a concurrent resolve that already moved it.
        throw new DisputeError('DISPUTE_ALREADY_RESOLVED', 'dispute was already resolved', {
          orderId,
        });
      }
      return { resolved, deferredEvent, result, pendingRefund };
    });

    this.transitions.emitDeferred(outcome.deferredEvent);
    // The order's owning customer is the dispute-resolved notification target.
    const order = await this.orders.findById(orderId);
    const userIdForOrder = order?.userId ?? outcome.resolved.openedByUserId;
    return {
      dispute: outcome.resolved,
      orderId,
      userIdForOrder,
      pendingRefund: outcome.pendingRefund,
    };
  }

  private emitResolved(
    orderId: string,
    disputeId: string,
    userId: string,
    detail: {
      readonly resolution: 'refund' | 'no_action';
      readonly refundAmountCents: number | null;
      readonly note: string | null;
      readonly occurredAt: Date;
    },
  ): void {
    this.emit(
      DISPUTE_RESOLVED_EVENT,
      new DisputeResolvedEvent({
        disputeId,
        orderId,
        userId,
        resolution: detail.resolution,
        refundAmountCents: detail.refundAmountCents,
        note: detail.note,
        occurredAt: detail.occurredAt,
      }),
      orderId,
    );
  }

  private emit(eventName: string, payload: object, orderId: string): void {
    try {
      this.events.emit(eventName, payload);
    } catch (err) {
      // The dispute mutation is already durable; a notifier crash must not
      // fail the response. Log and move on.
      this.logger.error(
        { orderId, event: eventName, err },
        `${eventName} subscriber threw — dispute change is durable, downstream side-effects may be missed`,
      );
    }
  }
}

const CURSOR_SEPARATOR = '|';

function encodeCursor(cursor: DisputeCursor): string {
  return Buffer.from(
    `${cursor.createdAt.toISOString()}${CURSOR_SEPARATOR}${cursor.id}`,
    'utf8',
  ).toString('base64url');
}

function decodeCursor(token: string): DisputeCursor | null {
  const decoded = Buffer.from(token, 'base64url').toString('utf8');
  const sep = decoded.indexOf(CURSOR_SEPARATOR);
  if (sep <= 0) return null;
  const isoPart = decoded.slice(0, sep);
  const idPart = decoded.slice(sep + 1);
  if (idPart.length === 0) return null;
  const createdAt = new Date(isoPart);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== isoPart) return null;
  return { createdAt, id: idPart };
}
