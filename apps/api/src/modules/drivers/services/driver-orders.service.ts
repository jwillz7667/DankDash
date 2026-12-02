/**
 * DriverOrdersService — the driver app's read + write surface for an
 * order currently in their hands.
 *
 *   GET  /v1/driver/orders/:id                   → DriverOrderDetailResponse
 *   POST /v1/driver/orders/:id/pickup-confirm    → DriverOrderDetailResponse
 *   POST /v1/driver/orders/:id/delivery-confirm  → DriverOrderDetailResponse
 *
 * Three structural choices to flag:
 *
 *   1. Driver-scoped lookups. Every query pairs (orderId, driverUserId)
 *      in the WHERE so a cross-driver id resolves to null and surfaces as
 *      404 — same response shape as a missing order. A driver who pastes
 *      another driver's order id cannot enumerate the assignment graph
 *      by status code.
 *
 *   2. Snapshot-first projection. The dropoff address comes from
 *      `orders.delivery_address_snapshot` (JSONB frozen at checkout), not
 *      from a live `user_addresses` join. The customer can edit or
 *      delete the address after checkout; the driver still needs the
 *      original drop. The dispensary and customer rows are joined live
 *      because their identifiers do not change.
 *
 *   3. Driver custody follows the order (audit 2026-12-02 C-1). Every
 *      transition that changes what the driver is doing runs in ONE
 *      transaction with the matching `drivers` row update, locked driver
 *      → order (the shift / claim / accept discipline):
 *        - depart            → driver status `en_route_dropoff`
 *        - delivery-confirm  → driver released (`current_order_id` NULL,
 *                              status `online`), delivery counted
 *        - return            → driver released, stock restored
 *        - cancel            → driver released, offer released
 *      so a driver is never left holding a terminal order.
 *
 *   4. Delivery-time sale hours (H-4). delivery-confirm re-checks the
 *      dispensary's effective sale window at the moment of handoff;
 *      outside it the delivery is refused (422 COMPLIANCE_HOURS_VIOLATION)
 *      and the driver must use the return route.
 *
 *   5. Status transitions never bypass OrderTransitionService. The pickup-
 *      and delivery-confirm flows hand the driver-supplied location +
 *      timestamp through as the event payload; the XState machine in
 *      `@dankdash/orders` enforces legal predecessors, and the ID-scan
 *      compliance gate lives in OrdersRepository so even a future caller
 *      can't reach `delivered` without a Veriff pass.
 *
 * The customer's last name is initialed ("Sam J.") at the boundary; the
 * raw last name never leaves the service. Phone is masked to last-4 —
 * Phase 23 will route tap-to-call through Twilio Proxy so the driver
 * never sees the raw E.164.
 */
import {
  type Database,
  type DispatchOffersRepository,
  type DispensariesRepository,
  type Dispensary,
  type DriversRepository,
  type Order,
  type OrderEvent,
  type OrderEventsRepository,
  type OrderItem,
  type OrderInventoryRestorationsRepository,
  type OrderItemsRepository,
  type OrdersRepository,
  type User,
  type UsersRepository,
} from '@dankdash/db';
import { DriverError, NotFoundError } from '@dankdash/types';
import { Injectable, Logger } from '@nestjs/common';
import {
  OrderResponseSchema,
  type OrderItemResponse,
  type OrderResponse,
} from '../../checkout/dto/index.js';
import { type OrderEventResponse } from '../../orders/dto/index.js';
import {
  OrderTransitionService,
  type DeferredTransitionResult,
} from '../../orders/order-transition.service.js';
import { assertOpenForHandoff } from './handoff-hours.js';
import type {
  DriverArriveRequest,
  DriverCancelDeliveryRequest,
  DriverCancelDeliveryResponse,
  DriverCustomerSummary,
  DriverDeliveryConfirmRequest,
  DriverDepartRequest,
  DriverDispensarySummary,
  DriverDropoffAddress,
  DriverIdScanState,
  DriverOrderDetailResponse,
  DriverPickupConfirmRequest,
  DriverReturnToStoreRequest,
} from '../dto/index.js';

export interface DriverOrdersScopedRepos {
  readonly orders: OrdersRepository;
  readonly orderItems: OrderItemsRepository;
  readonly orderEvents: OrderEventsRepository;
  readonly users: UsersRepository;
  readonly dispensaries: DispensariesRepository;
  readonly drivers: DriversRepository;
  readonly dispatchOffers: DispatchOffersRepository;
  readonly inventory: OrderInventoryRestorationsRepository;
}

export type DriverOrdersScopedReposFactory = (db: Database) => DriverOrdersScopedRepos;

@Injectable()
export class DriverOrdersService {
  private readonly logger = new Logger(DriverOrdersService.name);

  constructor(
    private readonly db: Database,
    private readonly reposFor: DriverOrdersScopedReposFactory,
    private readonly orderTransitions: OrderTransitionService,
  ) {}

  /**
   * GET /v1/driver/orders/:id. Hydrates four parallel reads after the
   * order-detail lookup confirms the driver owns this row:
   *
   *   - items + events (always)
   *   - customer (users.id = order.userId, always)
   *   - dispensary (dispensaries.id = order.dispensaryId, always)
   *
   * If the customer or dispensary row is missing (impossible under the
   * `onDelete: 'restrict'` FK but possible mid-test-mutation) we 404 —
   * the driver should never see a half-formed order.
   */
  async getForDriver(driverUserId: string, orderId: string): Promise<DriverOrderDetailResponse> {
    const scoped = this.reposFor(this.db);
    const order = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (order === null) {
      throw new NotFoundError('Order', orderId);
    }
    return this.hydrate(scoped, order);
  }

  /**
   * POST /v1/driver/orders/:id/pickup-confirm. Transitions the order
   * to `en_route_pickup` and writes an `order_pickup_confirmed` event
   * carrying the driver's location at the moment of the tap.
   *
   * Allowed FROM-states are `driver_assigned` (the dispatcher just
   * handed off the offer and the driver accepted) or `en_route_pickup`
   * itself (idempotent re-tap after a 5xx — the response shape is the
   * same as the first call). Any other state returns 409 from the
   * repository.
   *
   * The returned detail is the freshly-hydrated projection — the iOS
   * client renders it without a follow-up GET.
   */
  async confirmPickup(
    driverUserId: string,
    orderId: string,
    body: DriverPickupConfirmRequest,
  ): Promise<DriverOrderDetailResponse> {
    const scoped = this.reposFor(this.db);
    const order = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (order === null) {
      throw new NotFoundError('Order', orderId);
    }
    await this.orderTransitions.transition({
      orderId,
      event: 'DRIVER_EN_ROUTE_PICKUP',
      actor: { userId: driverUserId, role: 'driver' },
      payload: { location: body.location },
    });
    const refreshed = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (refreshed === null) {
      throw new NotFoundError('Order', orderId);
    }
    return this.hydrate(scoped, refreshed);
  }

  /**
   * POST /v1/driver/orders/:id/depart. Transitions the order to
   * `en_route_dropoff` — the driver has the bag and is leaving the
   * dispensary for the customer. The only legal FROM-state is
   * `picked_up`. The machine has no self-loop on `DRIVER_EN_ROUTE_DROPOFF`,
   * so a re-tap once the order has already advanced is rejected as an
   * invalid transition (`ORDER_INVALID_TRANSITION` → 422) — not silently
   * idempotent. The client must guard against double-taps rather than
   * rely on the server absorbing them.
   */
  async confirmDeparture(
    driverUserId: string,
    orderId: string,
    body: DriverDepartRequest,
  ): Promise<DriverOrderDetailResponse> {
    const scoped = this.reposFor(this.db);
    const order = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (order === null) {
      throw new NotFoundError('Order', orderId);
    }
    await this.withDriverCustody(driverUserId, orderId, async (tx, driverId) => {
      const transition = await this.orderTransitions.transitionWithinTx(
        {
          orderId,
          event: 'DRIVER_EN_ROUTE_DROPOFF',
          actor: { userId: driverUserId, role: 'driver' },
          payload: { location: body.location },
        },
        tx.db,
      );
      // The driver's own status follows the order: heading to the
      // customer now. Only while they still hold this order.
      if (driverId !== null) {
        await tx.repos.drivers.setStatus(driverId, 'en_route_dropoff');
      }
      return transition;
    });
    const refreshed = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (refreshed === null) {
      throw new NotFoundError('Order', orderId);
    }
    return this.hydrate(scoped, refreshed);
  }

  /**
   * POST /v1/driver/orders/:id/arrive. Transitions the order to
   * `arrived_at_dropoff` — the driver reached the customer. The next
   * legal step is the non-bypassable ID-scan session; arriving is what
   * unblocks `id-scan-session` (which requires the order be at
   * `arrived_at_dropoff`). The only legal FROM-state is `en_route_dropoff`.
   * The machine has no self-loop on `DRIVER_ARRIVED`, so a re-tap once the
   * order has already advanced is rejected as an invalid transition
   * (`ORDER_INVALID_TRANSITION` → 422) — not silently idempotent. The
   * client must guard against double-taps rather than rely on the server
   * absorbing them.
   */
  async confirmArrival(
    driverUserId: string,
    orderId: string,
    body: DriverArriveRequest,
  ): Promise<DriverOrderDetailResponse> {
    const scoped = this.reposFor(this.db);
    const order = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (order === null) {
      throw new NotFoundError('Order', orderId);
    }
    await this.orderTransitions.transition({
      orderId,
      event: 'DRIVER_ARRIVED',
      actor: { userId: driverUserId, role: 'driver' },
      payload: { location: body.location },
    });
    const refreshed = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (refreshed === null) {
      throw new NotFoundError('Order', orderId);
    }
    return this.hydrate(scoped, refreshed);
  }

  /**
   * POST /v1/driver/orders/:id/delivery-confirm. Transitions the order
   * to `delivered` and writes an `order_delivered` event carrying
   * location, timestamp, and any free-text driver note.
   *
   * Two gates fire inside OrdersRepository.transitionStatus:
   *
   *   - FROM-state in {`en_route_dropoff`, `arrived_at_dropoff`,
   *     `id_scan_passed`}. Anything else is 409 ORDER_STATE_INVALID.
   *
   *   - `delivery_id_scan_passed === true` on the row. Without it the
   *     repo throws 409 COMPLIANCE_ID_SCAN_REQUIRED — the non-bypassable
   *     handoff per Phase 20 §20.3.
   *
   * `deliveredAt` is set in the same UPDATE via the patch field so the
   * timestamp is co-committed with the status change.
   */
  async confirmDelivery(
    driverUserId: string,
    orderId: string,
    body: DriverDeliveryConfirmRequest,
    now: Date = new Date(),
  ): Promise<DriverOrderDetailResponse> {
    const scoped = this.reposFor(this.db);
    const order = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (order === null) {
      throw new NotFoundError('Order', orderId);
    }
    // H-4: the sale completes at the door, so the door moment must be
    // inside the dispensary's effective sale window.
    const dispensary = await scoped.dispensaries.findById(order.dispensaryId);
    assertOpenForHandoff(dispensary, orderId, now);

    await this.withDriverCustody(driverUserId, orderId, async (tx, driverId) => {
      const transition = await this.orderTransitions.transitionWithinTx(
        {
          orderId,
          event: 'DRIVER_DELIVERED',
          actor: { userId: driverUserId, role: 'driver' },
          payload: { location: body.location, notes: body.notes },
        },
        tx.db,
      );
      if (driverId !== null) {
        await tx.repos.drivers.incrementDeliveryCount(driverId);
      }
      return transition;
    });
    const refreshed = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (refreshed === null) {
      throw new NotFoundError('Order', orderId);
    }
    return this.hydrate(scoped, refreshed);
  }

  /**
   * POST /v1/driver/orders/:id/return (audit H-12). The driver brings the
   * product back to the dispensary: `DRIVER_RETURNED` → `returned_to_store`
   * from whatever states the machine allows (`id_scan_failed`, and
   * `id_scan_passed` when the sale window closed before delivery). In the
   * same transaction: the driver is released back to `online` and the
   * order's stock is restored (one-shot per order via the restoration
   * ledger, so it composes with any other restore path).
   */
  async returnToStore(
    driverUserId: string,
    orderId: string,
    body: DriverReturnToStoreRequest,
  ): Promise<DriverOrderDetailResponse> {
    const scoped = this.reposFor(this.db);
    const order = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (order === null) {
      throw new NotFoundError('Order', orderId);
    }
    await this.withDriverCustody(driverUserId, orderId, async (tx) => {
      const transition = await this.orderTransitions.transitionWithinTx(
        {
          orderId,
          event: 'DRIVER_RETURNED',
          actor: { userId: driverUserId, role: 'driver' },
          reason: body.reason,
          payload: { reason: body.reason, location: body.location ?? null },
        },
        tx.db,
      );
      await tx.repos.inventory.restoreForOrder(orderId, 'returned_to_store');
      return transition;
    });
    const refreshed = await scoped.orders.findByIdForDriver(orderId, driverUserId);
    if (refreshed === null) {
      throw new NotFoundError('Order', orderId);
    }
    return this.hydrate(scoped, refreshed);
  }

  /**
   * Run a driver-custody transition: one transaction that locks the
   * driver row FOR UPDATE (driver → order lock order, like claim / accept
   * / cancel), runs `work` (which performs the order transition through
   * the chokepoint), and then releases the driver if the order reached a
   * terminal state. The deferred `OrderTransitionedEvent` is emitted after
   * commit.
   *
   * `work` receives the driver's `drivers.id` only when the driver row is
   * locked AND still holds `orderId`; otherwise `null` (a legacy row whose
   * assignment drifted), in which case the order still transitions but no
   * driver-row write happens.
   */
  private async withDriverCustody(
    driverUserId: string,
    orderId: string,
    work: (
      tx: { readonly db: Database; readonly repos: DriverOrdersScopedRepos },
      driverId: string | null,
    ) => Promise<DeferredTransitionResult>,
  ): Promise<void> {
    const outcome = await this.db.transaction(async (txDb) => {
      const repos = this.reposFor(txDb);
      const driver = await repos.drivers.findByUserId(driverUserId);
      const locked = driver === null ? null : await repos.drivers.findByIdForUpdate(driver.id);
      const holdsOrder = locked !== null && locked.currentOrderId === orderId;
      if (locked !== null && !holdsOrder) {
        this.logger.warn(
          { orderId, driverId: locked.id, currentOrderId: locked.currentOrderId },
          'driver custody transition on an order the driver row does not hold',
        );
      }
      const transition = await work({ db: txDb, repos }, holdsOrder ? locked.id : null);
      if (holdsOrder && isDriverReleasingStatus(transition.result.toStatus)) {
        await repos.drivers.releaseFromOrder(locked.id, orderId, 'online');
      }
      return transition;
    });
    this.orderTransitions.emitDeferred(outcome.deferredEvent);
  }

  /**
   * POST /v1/driver/orders/:id/cancel. The driver backs out of an
   * accepted delivery BEFORE taking custody of the product. Legal
   * FROM-states are `driver_assigned` and `en_route_pickup` only — the
   * machine rejects anything later (cannabis in the car can only go
   * through delivery or return-to-store).
   *
   * One transaction, lock order driver → order (the same discipline the
   * shift/status surface uses; the offer row is mutated last via an
   * atomic conditional UPDATE, no lock needed):
   *
   *   1. Resolve + FOR UPDATE the driver row; require
   *      `current_order_id = :orderId` so a stale tab cannot cancel an
   *      order the driver no longer holds.
   *   2. DRIVER_CANCELED through the transition chokepoint — locks the
   *      order, re-checks the machine edge and the assigned-driver
   *      authz, clears `orders.driver_id`, re-stamps
   *      `awaiting_driver_at` (fresh dispatch budget), and appends the
   *      immutable event rows with the reason + location payload.
   *   3. Release the driver's `accepted` dispatch offer to `declined` —
   *      without this the dispatch orchestrator sees an accepted
   *      history row, treats the attempt as done, and the order strands
   *      in `awaiting_driver` forever. The flip also excludes this
   *      driver from the re-offer round.
   *   4. Free the driver: `current_order_id = NULL`, status `online` —
   *      back on shift and dispatchable (they can flip to unavailable
   *      or end the shift afterwards; both are legal from `online`).
   *
   * The deferred OrderTransitionedEvent is emitted after commit, so the
   * vendor portal and the customer see the order drop back to
   * "finding a driver" through the normal realtime path.
   */
  async cancelDelivery(
    driverUserId: string,
    orderId: string,
    body: DriverCancelDeliveryRequest,
    now: Date = new Date(),
  ): Promise<DriverCancelDeliveryResponse> {
    const outcome = await this.db.transaction(async (tx) => {
      const scoped = this.reposFor(tx);

      const driver = await scoped.drivers.findByUserId(driverUserId);
      if (driver === null) {
        // A driver-role JWT without a drivers row should be impossible;
        // mirror the cross-driver 404 shape rather than leak topology.
        throw new NotFoundError('Order', orderId);
      }
      const locked = await scoped.drivers.findByIdForUpdate(driver.id);
      if (locked === null) {
        throw new NotFoundError('Order', orderId);
      }
      if (locked.currentOrderId !== orderId) {
        throw new DriverError(
          'DRIVER_ORDER_NOT_ACTIVE',
          'order is not this driver’s active delivery',
          { driverId: locked.id, orderId, currentOrderId: locked.currentOrderId },
        );
      }

      const transition = await this.orderTransitions.transitionWithinTx(
        {
          orderId,
          event: 'DRIVER_CANCELED',
          actor: { userId: driverUserId, role: 'driver' },
          patch: { driverId: null },
          reason: 'driver canceled before pickup',
          payload: { reason: body.reason, location: body.location, driverId: locked.id },
        },
        tx,
      );

      await scoped.dispatchOffers.releaseAcceptedForOrder(
        orderId,
        locked.id,
        now,
        'driver_canceled_after_accept',
      );

      await scoped.drivers.releaseFromOrder(locked.id, orderId, 'online');

      return transition;
    });

    this.orderTransitions.emitDeferred(outcome.deferredEvent);
    return { orderId, status: 'awaiting_driver' };
  }

  private async hydrate(
    scoped: DriverOrdersScopedRepos,
    order: Order,
  ): Promise<DriverOrderDetailResponse> {
    const [items, events, customer, dispensary] = await Promise.all([
      scoped.orderItems.listForOrder(order.id),
      scoped.orderEvents.listForOrder(order.id),
      scoped.users.findById(order.userId),
      scoped.dispensaries.findById(order.dispensaryId),
    ]);
    if (customer === null) {
      throw new NotFoundError('Order customer', order.userId);
    }
    if (dispensary === null) {
      throw new NotFoundError('Order dispensary', order.dispensaryId);
    }
    return {
      order: projectOrder(order, items),
      events: events.map(projectEvent),
      customer: projectCustomer(customer),
      dispensary: projectDispensary(dispensary),
      dropoff: projectDropoff(order),
      idScan: projectIdScan(order),
    };
  }
}

/**
 * Order states that end the driver's custody: once the order reaches one
 * of these the driver is released back to `online` in the same tx.
 */
const DRIVER_RELEASING_STATUSES: ReadonlySet<Order['status']> = new Set<Order['status']>([
  'delivered',
  'returned_to_store',
  'canceled',
  'awaiting_driver',
]);

function isDriverReleasingStatus(status: Order['status']): boolean {
  return DRIVER_RELEASING_STATUSES.has(status);
}

function projectOrder(order: Order, items: readonly OrderItem[]): OrderResponse {
  const projected: OrderResponse = {
    id: order.id,
    shortCode: order.shortCode,
    userId: order.userId,
    dispensaryId: order.dispensaryId,
    deliveryAddressId: order.deliveryAddressId,
    status: order.status,
    subtotalCents: order.subtotalCents,
    cannabisTaxCents: order.cannabisTaxCents,
    salesTaxCents: order.salesTaxCents,
    deliveryFeeCents: order.deliveryFeeCents,
    driverTipCents: order.driverTipCents,
    discountCents: order.discountCents,
    totalCents: order.totalCents,
    items: items.map(projectOrderItem),
    scheduledFor: order.scheduledFor === null ? null : order.scheduledFor.toISOString(),
    placedAt: order.placedAt.toISOString(),
    statusChangedAt: order.statusChangedAt.toISOString(),
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
  return OrderResponseSchema.parse(projected);
}

function projectOrderItem(item: OrderItem): OrderItemResponse {
  return {
    id: item.id,
    listingId: item.listingId,
    productSnapshot: item.productSnapshot as Record<string, unknown>,
    quantity: item.quantity,
    unitPriceCents: item.unitPriceCents,
    lineSubtotalCents: item.lineSubtotalCents,
    thcMgTotal: item.thcMgTotal,
    cbdMgTotal: item.cbdMgTotal,
    weightGramsTotal: item.weightGramsTotal,
    cannabisTaxCents: item.cannabisTaxCents,
    salesTaxCents: item.salesTaxCents,
    createdAt: item.createdAt.toISOString(),
  };
}

function projectEvent(event: OrderEvent): OrderEventResponse {
  return {
    id: event.id,
    orderId: event.orderId,
    eventType: event.eventType,
    actorUserId: event.actorUserId,
    actorRole: event.actorRole,
    payload: event.payload as Record<string, unknown>,
    occurredAt: event.occurredAt.toISOString(),
  };
}

function projectCustomer(user: User): DriverCustomerSummary {
  return {
    firstName: user.firstName,
    lastName: initial(user.lastName),
    maskedPhone: maskPhone(user.phone),
  };
}

function projectDispensary(dispensary: Dispensary): DriverDispensarySummary {
  const [lng, lat] = dispensary.location.coordinates;
  return {
    id: dispensary.id,
    name: dispensary.dba ?? dispensary.legalName,
    addressLine1: dispensary.addressLine1,
    addressLine2: dispensary.addressLine2,
    city: dispensary.city,
    state: dispensary.region,
    postalCode: dispensary.postalCode,
    latitude: lat,
    longitude: lng,
    phone: dispensary.phone,
  };
}

/**
 * Reads `orders.delivery_address_snapshot` — the JSONB frozen at
 * checkout. Field-by-field narrowing because the column is `unknown`
 * at the type system level; we trust the checkout writer to have shaped
 * it correctly (see checkout.service.ts `serializeAddress`).
 */
function projectDropoff(order: Order): DriverDropoffAddress {
  const snapshot = order.deliveryAddressSnapshot as DropoffSnapshotRaw;
  const [lng, lat] = snapshot.location.coordinates;
  return {
    line1: snapshot.line1,
    line2: snapshot.line2,
    city: snapshot.city,
    state: snapshot.region,
    postalCode: snapshot.postalCode,
    latitude: lat,
    longitude: lng,
    instructions: snapshot.deliveryInstructions,
  };
}

function projectIdScan(order: Order): DriverIdScanState {
  return {
    passed: order.deliveryIdScanPassed === true,
    verificationId: order.deliveryIdScanRef,
    scannedAt: order.deliveryIdScanAt === null ? null : order.deliveryIdScanAt.toISOString(),
  };
}

interface DropoffSnapshotRaw {
  readonly line1: string;
  readonly line2: string | null;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly location: { readonly type: 'Point'; readonly coordinates: readonly [number, number] };
  readonly deliveryInstructions: string | null;
}

function initial(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return `${trimmed.charAt(0)}.`;
}

function maskPhone(phone: string | null): string | null {
  if (phone === null) return null;
  if (phone.length < 5) return null;
  return `••• ••• ${phone.slice(-4)}`;
}
