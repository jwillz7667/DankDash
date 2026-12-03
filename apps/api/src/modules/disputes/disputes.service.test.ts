/**
 * DisputesService unit tests with hand-rolled in-memory fakes for the
 * repositories, the order-transition chokepoint, and the refund flow.
 *
 * Covers:
 *   - openDispute happy path: DISPUTE_OPENED routed through the transition
 *     service inside the tx, dispute row created, both domain events emitted.
 *   - openDispute refusals: order not owned (404), not delivered (422),
 *     outside the 48h window (422), already disputed (409).
 *   - resolveDispute (no_action): note required (422); happy path fires
 *     DISPUTE_RESOLVED with stampTimestamp:false and records resolved_no_action.
 *   - resolveDispute (refund): creates the refund through RefundsService
 *     inside the resolve tx with the order total pre-filled and a derived
 *     reason code, links the refund id, records resolved_refund, and only
 *     finalizes after commit (a lost race leaves no orphan refund).
 *   - resolveDispute refusals: unknown/cross-tenant dispute (404), already
 *     resolved (409).
 *   - read + list paths, including cursor pagination.
 */
import {
  type Database,
  type DisputeWithOrderRow,
  type NewOrderDispute,
  type Order,
  type OrderDispute,
  type OrderDisputesRepository,
  type OrdersRepository,
} from '@dankdash/db';
import { DisputeError, NotFoundError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { DISPUTE_OPENED_EVENT, DISPUTE_RESOLVED_EVENT } from './dispute.events.js';
import { DisputesService, type DisputeScopedReposFactory } from './disputes.service.js';
import type { PendingRefund, RefundsService } from '../payments/refunds.service.js';
import type {
  OrderTransitionService,
  TransitionRequest,
} from '../orders/order-transition.service.js';
import type { VendorContext } from '../listings/vendor/vendor-context.types.js';

const USER_ID = '01935f3d-0000-7000-8000-000000000001';
const VENDOR_USER_ID = '01935f3d-0000-7000-8000-000000000002';
const ORDER_ID = '01935f3d-0000-7000-8000-0000000000d1';
const OTHER_ORDER_ID = '01935f3d-0000-7000-8000-0000000000d2';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000a1';
const OTHER_DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000a9';
const DISPUTE_ID = '01935f3d-0000-7000-8000-0000000000f1';
const REFUND_ID = '01935f3d-0000-7000-8000-0000000000f9';

const NOW = new Date('2026-07-02T12:00:00.000Z');
const DELIVERED_RECENT = new Date('2026-07-02T06:00:00.000Z'); // 6h ago
const DELIVERED_STALE = new Date('2026-06-30T06:00:00.000Z'); // >48h ago

const VENDOR_CTX: VendorContext = {
  dispensaryId: DISPENSARY_ID,
  userId: VENDOR_USER_ID,
  staffRole: 'manager',
  staffMemberId: '01935f3d-0000-7000-8000-0000000000b2',
};

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_ID,
    shortCode: 'ABC123',
    userId: USER_ID,
    dispensaryId: DISPENSARY_ID,
    status: 'delivered',
    deliveredAt: DELIVERED_RECENT,
    totalCents: 6_499,
    ...overrides,
  } as unknown as Order;
}

function makeDispute(overrides: Partial<OrderDispute> = {}): OrderDispute {
  return {
    id: DISPUTE_ID,
    orderId: ORDER_ID,
    dispensaryId: DISPENSARY_ID,
    openedByUserId: USER_ID,
    category: 'missing_item',
    description: 'A pre-roll was missing from my bag.',
    status: 'open',
    resolutionNote: null,
    resolutionRefundId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

class FakeOrdersRepo {
  constructor(private readonly orders: readonly Order[]) {}
  findByIdForUser = async (orderId: string, userId: string): Promise<Order | null> =>
    this.orders.find((o) => o.id === orderId && o.userId === userId) ?? null;
  findById = async (orderId: string): Promise<Order | null> =>
    this.orders.find((o) => o.id === orderId) ?? null;
}

class FakeDisputesRepo {
  public rows: OrderDispute[];
  public created: NewOrderDispute[] = [];
  public list: readonly DisputeWithOrderRow[] = [];
  constructor(rows: OrderDispute[] = []) {
    this.rows = rows;
  }
  findByOrderId = async (orderId: string): Promise<OrderDispute | null> =>
    this.rows.find((r) => r.orderId === orderId) ?? null;
  create = async (
    input: Omit<NewOrderDispute, 'id'> & { readonly id?: string },
  ): Promise<OrderDispute> => {
    this.created.push(input);
    const row = makeDispute({
      orderId: input.orderId,
      dispensaryId: input.dispensaryId,
      openedByUserId: input.openedByUserId,
      category: input.category,
      description: input.description,
      status: 'open',
    });
    this.rows.push(row);
    return row;
  };
  resolve = async (
    orderId: string,
    patch: {
      status: 'resolved_refund' | 'resolved_no_action' | 'withdrawn';
      resolutionNote: string | null;
      resolutionRefundId: string | null;
      resolvedByUserId: string;
      resolvedAt: Date;
    },
  ): Promise<OrderDispute | null> => {
    const row = this.rows.find((r) => r.orderId === orderId && r.status === 'open');
    if (row === undefined) return null;
    row.status = patch.status;
    row.resolutionNote = patch.resolutionNote;
    row.resolutionRefundId = patch.resolutionRefundId;
    row.resolvedByUserId = patch.resolvedByUserId;
    row.resolvedAt = patch.resolvedAt;
    return row;
  };
  listForDispensary = async (): Promise<readonly DisputeWithOrderRow[]> => this.list;
}

interface EmittedEvent {
  readonly name: string;
  readonly payload: unknown;
}

class FakeTransitions {
  public requests: TransitionRequest[] = [];
  public emitted = 0;
  transitionWithinTx = async (
    req: TransitionRequest,
  ): Promise<{ result: unknown; deferredEvent: object }> => {
    this.requests.push(req);
    return {
      result: { orderId: req.orderId, fromStatus: 'delivered', toStatus: 'disputed' },
      deferredEvent: { orderId: req.orderId },
    };
  };
  emitDeferred = (): void => {
    this.emitted += 1;
  };
}

class FakeRefunds {
  public calls: Array<{ orderId: string; amountCents: number; reasonCode: string }> = [];
  public finalized: string[] = [];
  public requiresAdminApproval = false;
  createPendingRefundInTx = async (
    _tx: unknown,
    _ctx: VendorContext,
    order: { readonly id: string },
    body: { amountCents: number; reasonCode: string; reasonNotes?: string },
  ): Promise<PendingRefund> => {
    this.calls.push({
      orderId: order.id,
      amountCents: body.amountCents,
      reasonCode: body.reasonCode,
    });
    return {
      refund: {
        id: REFUND_ID,
        orderId: order.id,
        amountCents: body.amountCents,
        reasonCode: body.reasonCode,
        reasonNotes: body.reasonNotes ?? null,
        initiatedBy: VENDOR_USER_ID,
        approvedBy: null,
        providerRef: null,
        status: 'pending',
        createdAt: NOW,
        completedAt: null,
        automatic: false,
        finalizeAttemptedAt: null,
      },
      requiresAdminApproval: this.requiresAdminApproval,
    };
  };
  finalizeAndNotify = async (refundId: string): Promise<void> => {
    this.finalized.push(refundId);
  };
}

interface Harness {
  readonly service: DisputesService;
  readonly disputes: FakeDisputesRepo;
  readonly transitions: FakeTransitions;
  readonly refunds: FakeRefunds;
  readonly events: EmittedEvent[];
}

function buildHarness(
  input: {
    orders?: readonly Order[];
    disputes?: OrderDispute[];
  } = {},
): Harness {
  const orders = new FakeOrdersRepo(input.orders ?? [makeOrder()]);
  const disputes = new FakeDisputesRepo(input.disputes ?? []);
  const transitions = new FakeTransitions();
  const refunds = new FakeRefunds();
  const events: EmittedEvent[] = [];
  const db = {
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn({} as Database),
  } as unknown as Database;
  const scopedReposFor: DisputeScopedReposFactory = () => ({
    disputes: disputes as unknown as OrderDisputesRepository,
  });
  const emitter = {
    emit: (name: string, payload: unknown): boolean => {
      events.push({ name, payload });
      return true;
    },
  };
  const service = new DisputesService(
    db,
    orders as unknown as OrdersRepository,
    disputes as unknown as OrderDisputesRepository,
    scopedReposFor,
    transitions as unknown as OrderTransitionService,
    refunds as unknown as RefundsService,
    emitter as never,
  );
  return { service, disputes, transitions, refunds, events };
}

describe('DisputesService.openDispute', () => {
  it('opens a dispute on a delivered order: transitions DISPUTE_OPENED and records the row', async () => {
    const h = buildHarness();

    const dispute = await h.service.openDispute(
      USER_ID,
      ORDER_ID,
      { category: 'missing_item', description: 'Missing a pre-roll.' },
      NOW,
    );

    expect(dispute.status).toBe('open');
    expect(dispute.category).toBe('missing_item');
    expect(h.transitions.requests[0]?.event).toBe('DISPUTE_OPENED');
    expect(h.transitions.requests[0]?.actor).toEqual({ userId: USER_ID, role: 'customer' });
    expect(h.transitions.emitted).toBe(1);
    expect(h.disputes.created).toHaveLength(1);
    expect(h.events.map((e) => e.name)).toContain(DISPUTE_OPENED_EVENT);
  });

  it('rejects an order the caller does not own with 404', async () => {
    const h = buildHarness({ orders: [] });
    await expect(
      h.service.openDispute(USER_ID, ORDER_ID, { category: 'other', description: 'x' }, NOW),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('rejects a non-delivered order as not eligible (422)', async () => {
    const h = buildHarness({ orders: [makeOrder({ status: 'en_route_dropoff' })] });
    await expect(
      h.service.openDispute(USER_ID, ORDER_ID, { category: 'late', description: 'x' }, NOW),
    ).rejects.toMatchObject({ code: 'DISPUTE_ORDER_NOT_ELIGIBLE', statusCode: 422 });
  });

  it('rejects a report outside the 48h window (422)', async () => {
    const h = buildHarness({ orders: [makeOrder({ deliveredAt: DELIVERED_STALE })] });
    await expect(
      h.service.openDispute(USER_ID, ORDER_ID, { category: 'quality', description: 'x' }, NOW),
    ).rejects.toMatchObject({ code: 'DISPUTE_WINDOW_CLOSED', statusCode: 422 });
  });

  it('rejects a second dispute on the same order (409)', async () => {
    const h = buildHarness({ disputes: [makeDispute()] });
    await expect(
      h.service.openDispute(USER_ID, ORDER_ID, { category: 'other', description: 'x' }, NOW),
    ).rejects.toMatchObject({ code: 'DISPUTE_ALREADY_EXISTS', statusCode: 409 });
  });
});

describe('DisputesService.resolveDispute', () => {
  it('no_action requires a note', async () => {
    const h = buildHarness({ disputes: [makeDispute()] });
    await expect(
      h.service.resolveDispute(VENDOR_CTX, ORDER_ID, { resolution: 'no_action' }, NOW),
    ).rejects.toMatchObject({ code: 'DISPUTE_RESOLUTION_NOTE_REQUIRED', statusCode: 422 });
  });

  it('no_action resolves the dispute and fires DISPUTE_RESOLVED without re-stamping delivered_at', async () => {
    const h = buildHarness({ disputes: [makeDispute()] });

    const dispute = await h.service.resolveDispute(
      VENDOR_CTX,
      ORDER_ID,
      { resolution: 'no_action', resolutionNote: 'Reviewed the photos; order was complete.' },
      NOW,
    );

    expect(dispute.status).toBe('resolved_no_action');
    expect(dispute.resolutionNote).toContain('Reviewed');
    const req = h.transitions.requests[0];
    expect(req?.event).toBe('DISPUTE_RESOLVED');
    expect(req?.stampTimestamp).toBe(false);
    expect(h.refunds.calls).toHaveLength(0);
    expect(h.events.map((e) => e.name)).toContain(DISPUTE_RESOLVED_EVENT);
  });

  it('refund resolution delegates to the refund flow with the order total pre-filled', async () => {
    const h = buildHarness({ disputes: [makeDispute()] });

    const dispute = await h.service.resolveDispute(
      VENDOR_CTX,
      ORDER_ID,
      { resolution: 'refund' },
      NOW,
    );

    expect(h.refunds.calls[0]).toEqual({
      orderId: ORDER_ID,
      amountCents: 6_499,
      reasonCode: 'dispute_missing_item',
    });
    expect(dispute.status).toBe('resolved_refund');
    expect(dispute.resolutionRefundId).toBe(REFUND_ID);
    expect(h.transitions.requests[0]?.event).toBe('DISPUTE_RESOLVED');
    // Created inside the resolve tx, finalized after commit.
    expect(h.refunds.finalized).toEqual([REFUND_ID]);
  });

  it('leaves a refund above the auto-approve limit pending for an admin', async () => {
    const h = buildHarness({ disputes: [makeDispute()] });
    h.refunds.requiresAdminApproval = true;

    const dispute = await h.service.resolveDispute(
      VENDOR_CTX,
      ORDER_ID,
      { resolution: 'refund' },
      NOW,
    );

    expect(dispute.resolutionRefundId).toBe(REFUND_ID);
    expect(h.refunds.finalized).toHaveLength(0);
  });

  it('a lost resolve race rolls back before finalizing, so no orphan refund is paid (M-7)', async () => {
    // The dispute row was resolved by a concurrent request between our read
    // and our transaction: resolve() matches nothing and the tx throws.
    const h = buildHarness({ disputes: [makeDispute()] });
    h.disputes.resolve = async () => null;

    await expect(
      h.service.resolveDispute(VENDOR_CTX, ORDER_ID, { resolution: 'refund' }, NOW),
    ).rejects.toMatchObject({ code: 'DISPUTE_ALREADY_RESOLVED' });
    expect(h.refunds.finalized).toHaveLength(0);
  });

  it('refund resolution honours an explicit partial amount', async () => {
    const h = buildHarness({ disputes: [makeDispute()] });
    await h.service.resolveDispute(
      VENDOR_CTX,
      ORDER_ID,
      { resolution: 'refund', refundAmountCents: 2_000 },
      NOW,
    );
    expect(h.refunds.calls[0]?.amountCents).toBe(2_000);
  });

  it('rejects an unknown / cross-tenant dispute with 404', async () => {
    const h = buildHarness({
      disputes: [makeDispute({ dispensaryId: OTHER_DISPENSARY_ID })],
    });
    await expect(
      h.service.resolveDispute(VENDOR_CTX, ORDER_ID, { resolution: 'refund' }, NOW),
    ).rejects.toMatchObject({ code: 'DISPUTE_NOT_FOUND', statusCode: 404 });
  });

  it('rejects an already-resolved dispute with 409', async () => {
    const h = buildHarness({ disputes: [makeDispute({ status: 'resolved_refund' })] });
    await expect(
      h.service.resolveDispute(
        VENDOR_CTX,
        ORDER_ID,
        { resolution: 'no_action', resolutionNote: 'x' },
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'DISPUTE_ALREADY_RESOLVED', statusCode: 409 });
  });
});

describe('DisputesService reads', () => {
  it('getDisputeForUser returns the dispute for the owning customer', async () => {
    const h = buildHarness({ disputes: [makeDispute()] });
    const dispute = await h.service.getDisputeForUser(USER_ID, ORDER_ID);
    expect(dispute.id).toBe(DISPUTE_ID);
  });

  it('getDisputeForUser 404s when no dispute exists', async () => {
    const h = buildHarness();
    await expect(h.service.getDisputeForUser(USER_ID, ORDER_ID)).rejects.toMatchObject({
      code: 'DISPUTE_NOT_FOUND',
    });
  });

  it('getDisputeForDispensary is probe-resistant across tenants', async () => {
    const h = buildHarness({ disputes: [makeDispute({ dispensaryId: OTHER_DISPENSARY_ID })] });
    await expect(h.service.getDisputeForDispensary(DISPENSARY_ID, ORDER_ID)).rejects.toMatchObject({
      code: 'DISPUTE_NOT_FOUND',
    });
  });

  it('listForDispensary emits a nextCursor when a full page + 1 is returned', async () => {
    const h = buildHarness();
    const rows: DisputeWithOrderRow[] = [
      {
        ...makeDispute({ id: DISPUTE_ID, orderId: ORDER_ID }),
        orderShortCode: 'ABC123',
        orderTotalCents: 6_499,
        orderDeliveredAt: DELIVERED_RECENT,
      },
      {
        ...makeDispute({ id: '01935f3d-0000-7000-8000-0000000000f2', orderId: OTHER_ORDER_ID }),
        orderShortCode: 'DEF456',
        orderTotalCents: 4_200,
        orderDeliveredAt: DELIVERED_RECENT,
      },
    ];
    h.disputes.list = rows;
    const page = await h.service.listForDispensary(DISPENSARY_ID, { status: 'open', limit: 1 });
    expect(page.disputes).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
  });

  it('rejects a malformed cursor', async () => {
    const h = buildHarness();
    await expect(
      h.service.listForDispensary(DISPENSARY_ID, { limit: 50, cursor: '!!!not-base64!!!' }),
    ).rejects.toBeInstanceOf(DisputeError);
  });
});
