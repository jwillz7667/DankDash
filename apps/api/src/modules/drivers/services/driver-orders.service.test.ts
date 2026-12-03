/**
 * Unit tests for DriverOrdersService.
 *
 * Coverage:
 *
 *   - GET happy path: looks up via `findByIdForDriver`, hydrates four
 *     parallel reads, projects with initialed last name + masked phone,
 *     surfaces dropoff snapshot.
 *   - GET 404 for unknown id OR cross-driver id (the repo seam returns
 *     null in both cases — the service must not distinguish).
 *   - GET 404 when the joined customer or dispensary row is missing.
 *
 *   - pickup-confirm happy path: forwards the location payload via
 *     `OrderTransitionService.transition` with event
 *     `DRIVER_EN_ROUTE_PICKUP`; returns the refreshed projection. The
 *     state-machine in `@dankdash/orders` is responsible for the
 *     FROM-state guard — the service just submits the typed event.
 *   - pickup-confirm 404 for cross-driver id — no transition fired.
 *   - pickup-confirm propagates a 409 ConflictError from the transition
 *     layer (the state-machine rejects an illegal predecessor).
 *
 *   - delivery-confirm happy path: forwards location + notes payload
 *     via event `DRIVER_DELIVERED`. The repo sets `deliveredAt`
 *     automatically through `STATUS_TIMESTAMP_COLUMN`.
 *   - delivery-confirm 404 for cross-driver id.
 *   - delivery-confirm propagates a 409 COMPLIANCE_ID_SCAN_REQUIRED
 *     from the repo's ID-scan gate (the gate itself is exercised by
 *     the repo-level tests; the service must NOT swallow it).
 *
 *   - cancel happy path: locks the driver row, fires DRIVER_CANCELED
 *     through `transitionWithinTx` with `patch: { driverId: null }`,
 *     releases the accepted dispatch offer, frees the driver back to
 *     `online`, and emits the deferred event only after the tx body
 *     resolves.
 *   - cancel 404 when the JWT user has no drivers row.
 *   - cancel 409 DRIVER_ORDER_NOT_ACTIVE when the order is not the
 *     driver's `current_order_id` (stale tab) — nothing mutated.
 *   - cancel propagates the 422 machine rejection after pickup and
 *     skips every post-transition mutation (rollback semantics).
 *
 * The OrderTransitionService dependency is a fake that records every
 * transition request — so the test pins the exact event, actor, and
 * payload the service threads through.
 */
import { OrderError } from '@dankdash/orders';
import { ConflictError, DriverError, NotFoundError } from '@dankdash/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { OrderTransitionedEvent } from '../../orders/order-transition.events.js';
import { DriverOrdersService, type DriverOrdersScopedRepos } from './driver-orders.service.js';
import type {
  DeferredTransitionResult,
  OrderTransitionService,
  TransitionRequest,
  TransitionResult,
} from '../../orders/order-transition.service.js';
import type {
  Database,
  DispatchOffer,
  DispatchOffersRepository,
  DispensariesRepository,
  Dispensary,
  Driver,
  DriverStatus,
  DriversRepository,
  Order,
  OrderEvent,
  OrderEventsRepository,
  OrderItem,
  OrderInventoryRestorationsRepository,
  OrderItemsRepository,
  OrdersRepository,
  OrderStatus,
  User,
  UsersRepository,
} from '@dankdash/db';

const DRIVER_USER_ID = '01935f3d-0000-7000-8000-000000000101';
const ORDER_ID = '01935f3d-0000-7000-8000-000000000110';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-000000000120';
const ADDRESS_ID = '01935f3d-0000-7000-8000-000000000130';
const CUSTOMER_ID = '01935f3d-0000-7000-8000-000000000140';
const DRIVER_ID = '01935f3d-0000-7000-8000-000000000150';

// transaction() is a passthrough so cancelDelivery's tx body runs against
// the same fakes; rollback semantics are asserted by checking that
// nothing after a thrown step recorded a call.
const FAKE_DB = {
  transaction: <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(FAKE_DB),
} as unknown as Database;

const PIN_NOW = new Date('2026-05-15T20:30:00.000Z');
/** 03:00 America/Chicago (CDT): inside MN's statutory 02:00-08:00 closure. */
const CLOSED_NOW = new Date('2026-05-16T08:00:00.000Z');
const DAY_HOURS = { open: '08:00', close: '26:00' };
const OPEN_EVERY_DAY = {
  mon: DAY_HOURS,
  tue: DAY_HOURS,
  wed: DAY_HOURS,
  thu: DAY_HOURS,
  fri: DAY_HOURS,
  sat: DAY_HOURS,
  sun: DAY_HOURS,
};

const SAMPLE_SNAPSHOT = {
  id: ADDRESS_ID,
  label: 'Home',
  line1: '345 Park Ave',
  line2: 'Apt 4B',
  city: 'St Paul',
  region: 'MN',
  postalCode: '55102',
  country: 'US',
  location: { type: 'Point' as const, coordinates: [-93.094, 44.953] as const },
  deliveryInstructions: 'Leave with doorman',
};

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_ID,
    shortCode: 'ABC123',
    userId: CUSTOMER_ID,
    dispensaryId: DISPENSARY_ID,
    deliveryAddressId: ADDRESS_ID,
    driverId: DRIVER_USER_ID,
    status: 'driver_assigned',
    statusChangedAt: PIN_NOW,
    subtotalCents: 5000,
    cannabisTaxCents: 500,
    salesTaxCents: 300,
    deliveryFeeCents: 500,
    driverTipCents: 200,
    discountCents: 0,
    totalCents: 6500,
    promoCodeId: null,
    discountFundedBy: null,
    complianceCheckPayload: {},
    deliveryAddressSnapshot: SAMPLE_SNAPSHOT,
    scheduledFor: null,
    placedAt: new Date('2026-05-15T18:00:00.000Z'),
    paymentFailedAt: null,
    acceptedAt: new Date('2026-05-15T18:05:00.000Z'),
    rejectedAt: null,
    preppingAt: new Date('2026-05-15T18:10:00.000Z'),
    preparedAt: new Date('2026-05-15T18:30:00.000Z'),
    awaitingDriverAt: new Date('2026-05-15T18:31:00.000Z'),
    dispatchFailedAt: null,
    driverAssignedAt: PIN_NOW,
    enRoutePickupAt: null,
    pickedUpAt: null,
    enRouteDropoffAt: null,
    arrivedAtDropoffAt: null,
    idScanPendingAt: null,
    deliveredAt: null,
    returnedToStoreAt: null,
    canceledAt: null,
    canceledBy: null,
    cancelReason: null,
    disputedAt: null,
    deliveryIdScanRef: null,
    deliveryIdScanPassed: null,
    deliveryIdScanAt: null,
    customerRating: null,
    customerReview: null,
    dispensaryRating: null,
    driverRating: null,
    ratedAt: null,
    createdAt: new Date('2026-05-15T18:00:00.000Z'),
    updatedAt: PIN_NOW,
    ...overrides,
  };
}

function makeCustomer(overrides: Partial<User> = {}): User {
  return {
    id: CUSTOMER_ID,
    email: 'sam@example.com',
    phone: '+16125554321',
    passwordHash: 'argon2id$placeholder',
    role: 'customer',
    status: 'active',
    firstName: 'Sam',
    lastName: 'Jenkins',
    dateOfBirth: '1996-01-01',
    kycVerifiedAt: new Date('2025-06-01T12:00:00.000Z'),
    kycProvider: 'veriff',
    kycProviderRef: 'veriff-ref-001',
    mfaEnabled: false,
    mfaSecretEnc: null,
    mfaPendingSecretEnc: null,
    mfaPendingExpiresAt: null,
    mfaLastUsedStep: null,
    lastLoginAt: null,
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
    updatedAt: new Date('2025-01-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

function makeDispensary(overrides: Partial<Dispensary> = {}): Dispensary {
  return {
    id: DISPENSARY_ID,
    legalName: 'Twin Cities Cannabis Co.',
    dba: 'TC Cannabis',
    licenseNumber: 'OCM-12345',
    licenseType: 'retailer',
    licenseIssuedAt: '2024-01-01',
    licenseExpiresAt: '2028-01-01',
    metrcFacilityId: null,
    metrcApiKeyEnc: null,
    posProvider: 'manual',
    posCredentialsEnc: null,
    posLastSyncedAt: null,
    addressLine1: '12 Main St',
    addressLine2: null,
    city: 'Minneapolis',
    region: 'MN',
    postalCode: '55401',
    location: { type: 'Point', coordinates: [-93.265, 44.978] },
    deliveryPolygon: {
      type: 'Polygon',
      coordinates: [
        [
          [-93.3, 44.9],
          [-93.2, 44.9],
          [-93.2, 45.0],
          [-93.3, 45.0],
          [-93.3, 44.9],
        ],
      ],
    },
    hoursJson: OPEN_EVERY_DAY,
    phone: '+16125550100',
    email: 'orders@tc.example',
    logoImageKey: null,
    heroImageKey: null,
    brandColorHex: null,
    aeropayAccountRef: null,
    isAcceptingOrders: true,
    ratingAvg: null,
    ratingCount: 0,
    status: 'active',
    createdAt: new Date('2024-06-01T00:00:00.000Z'),
    updatedAt: new Date('2024-06-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

/**
 * Driver row in the post-accept state: status already flipped to
 * `en_route_pickup` and `current_order_id` stamped (the offer-accept
 * flow does both immediately, before pickup-confirm).
 */
function makeDriver(overrides: Partial<Driver> = {}): Driver {
  return {
    id: DRIVER_ID,
    userId: DRIVER_USER_ID,
    licenseNumberHash: new Uint8Array(32),
    vehicleMake: null,
    vehicleModel: null,
    vehicleYear: null,
    vehiclePlate: null,
    vehicleColor: null,
    insuranceDocKey: null,
    licenseDocKey: null,
    registrationDocKey: null,
    insuranceExpiresAt: '2026-12-31',
    backgroundCheckPassedAt: '2026-01-01',
    backgroundCheckProviderRef: null,
    aeropayAccountRef: null,
    currentStatus: 'en_route_pickup',
    lastStatusChangeAt: PIN_NOW,
    currentLocation: null,
    currentLocationUpdatedAt: null,
    currentOrderId: ORDER_ID,
    ratingAvg: null,
    ratingCount: 0,
    totalDeliveries: 0,
    createdAt: PIN_NOW,
    updatedAt: PIN_NOW,
    ...overrides,
  };
}

class FakeOrdersRepo implements Pick<OrdersRepository, 'findByIdForDriver'> {
  public rows = new Map<string, Order>();
  public callsByDriverId: { orderId: string; driverUserId: string }[] = [];

  seed(row: Order): void {
    this.rows.set(`${row.id}:${row.driverId ?? ''}`, row);
  }

  findByIdForDriver(orderId: string, driverUserId: string): Promise<Order | null> {
    this.callsByDriverId.push({ orderId, driverUserId });
    return Promise.resolve(this.rows.get(`${orderId}:${driverUserId}`) ?? null);
  }
}

class FakeOrderItemsRepo implements Pick<OrderItemsRepository, 'listForOrder'> {
  public rows: OrderItem[] = [];
  listForOrder(orderId: string): Promise<readonly OrderItem[]> {
    return Promise.resolve(this.rows.filter((r) => r.orderId === orderId));
  }
}

class FakeOrderEventsRepo implements Pick<OrderEventsRepository, 'listForOrder'> {
  public rows: OrderEvent[] = [];
  listForOrder(orderId: string): Promise<readonly OrderEvent[]> {
    return Promise.resolve(this.rows.filter((r) => r.orderId === orderId));
  }
}

class FakeUsersRepo implements Pick<UsersRepository, 'findById'> {
  public rows = new Map<string, User>();
  seed(row: User): void {
    this.rows.set(row.id, row);
  }
  findById(id: string): Promise<User | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
}

class FakeDispensariesRepo implements Pick<DispensariesRepository, 'findById'> {
  public rows = new Map<string, Dispensary>();
  seed(row: Dispensary): void {
    this.rows.set(row.id, row);
  }
  findById(id: string): Promise<Dispensary | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
}

class FakeDriversRepo implements Pick<
  DriversRepository,
  | 'findByUserId'
  | 'findByIdForUpdate'
  | 'setStatus'
  | 'setCurrentOrder'
  | 'releaseFromOrder'
  | 'incrementDeliveryCount'
> {
  public row: Driver | null = null;
  public lockedIds: string[] = [];
  public setStatusCalls: { id: string; status: DriverStatus }[] = [];
  public setCurrentOrderCalls: { id: string; orderId: string | null }[] = [];
  public releaseCalls: { id: string; orderId: string; status: DriverStatus }[] = [];
  public incrementCalls: string[] = [];

  releaseFromOrder(id: string, orderId: string, status: DriverStatus = 'online'): Promise<boolean> {
    this.releaseCalls.push({ id, orderId, status });
    if (this.row?.id !== id || this.row.currentOrderId !== orderId) return Promise.resolve(false);
    this.row = { ...this.row, currentOrderId: null, currentStatus: status };
    return Promise.resolve(true);
  }

  incrementDeliveryCount(id: string): Promise<void> {
    this.incrementCalls.push(id);
    return Promise.resolve();
  }

  findByUserId(userId: string): Promise<Driver | null> {
    return Promise.resolve(this.row !== null && this.row.userId === userId ? this.row : null);
  }

  findByIdForUpdate(id: string): Promise<Driver | null> {
    this.lockedIds.push(id);
    return Promise.resolve(this.row !== null && this.row.id === id ? this.row : null);
  }

  setStatus(id: string, status: DriverStatus): Promise<void> {
    this.setStatusCalls.push({ id, status });
    if (this.row !== null && this.row.id === id) {
      this.row = { ...this.row, currentStatus: status };
    }
    return Promise.resolve();
  }

  setCurrentOrder(id: string, orderId: string | null): Promise<void> {
    this.setCurrentOrderCalls.push({ id, orderId });
    if (this.row !== null && this.row.id === id) {
      this.row = { ...this.row, currentOrderId: orderId };
    }
    return Promise.resolve();
  }
}

class FakeInventoryRepo implements Pick<OrderInventoryRestorationsRepository, 'restoreForOrder'> {
  public calls: { orderId: string; toStatus: OrderStatus }[] = [];
  restoreForOrder(orderId: string, toStatus: OrderStatus): Promise<boolean> {
    this.calls.push({ orderId, toStatus });
    return Promise.resolve(true);
  }
}

class FakeDispatchOffersRepo implements Pick<DispatchOffersRepository, 'releaseAcceptedForOrder'> {
  public releaseCalls: { orderId: string; driverId: string; now: Date; reason: string }[] = [];

  // The service treats the flip as fire-and-forget inside the tx and
  // never reads the returned row; null mirrors the no-accepted-row
  // no-op (racing second cancel).
  releaseAcceptedForOrder(
    orderId: string,
    driverId: string,
    now: Date,
    reason: string,
  ): Promise<DispatchOffer | null> {
    this.releaseCalls.push({ orderId, driverId, now, reason });
    return Promise.resolve(null);
  }
}

/**
 * Maps the driver-facing transition events to the order status the
 * real OrderTransitionService would arrive at after the XState
 * machine runs the predicate. Kept narrow on purpose — the test only
 * exercises the two events `DriverOrdersService` fires.
 */
function nextStatusForEvent(event: TransitionRequest['event']): Order['status'] {
  switch (event) {
    case 'DRIVER_EN_ROUTE_PICKUP':
      return 'en_route_pickup';
    case 'DRIVER_EN_ROUTE_DROPOFF':
      return 'en_route_dropoff';
    case 'DRIVER_ARRIVED':
      return 'arrived_at_dropoff';
    case 'DRIVER_DELIVERED':
      return 'delivered';
    case 'DRIVER_RETURNED':
      return 'returned_to_store';
    case 'DRIVER_CANCELED':
      return 'awaiting_driver';
    default:
      throw new Error(`FakeOrderTransitionService: unexpected event ${event}`);
  }
}

class FakeOrderTransitionService {
  public calls: TransitionRequest[] = [];
  public throwError: Error | null = null;
  public withinTxCalls: TransitionRequest[] = [];
  public throwOnWithinTx: Error | null = null;
  public emitDeferredCalls: OrderTransitionedEvent[] = [];

  constructor(private readonly orders: FakeOrdersRepo) {}

  transition = (req: TransitionRequest): Promise<TransitionResult> => {
    this.calls.push(req);
    if (this.throwError !== null) return Promise.reject(this.throwError);
    const existing = this.orders.rows.get(`${req.orderId}:${DRIVER_USER_ID}`);
    if (existing === undefined) {
      return Promise.reject(new Error(`fake transition: order ${req.orderId} not seeded`));
    }
    const toStatus = nextStatusForEvent(req.event);
    const next: Order = {
      ...existing,
      status: toStatus,
      statusChangedAt: new Date('2026-05-15T20:45:00.000Z'),
    };
    this.orders.rows.set(`${req.orderId}:${DRIVER_USER_ID}`, next);
    return Promise.resolve({
      orderId: req.orderId,
      fromStatus: existing.status,
      toStatus,
      occurredAt: next.statusChangedAt,
    });
  };

  // The composer path. Records into both `withinTxCalls` and `calls` so
  // the event / payload assertions read the same for either path. The
  // edge is the fake's static table, not the machine; the real edges are
  // pinned by the @dankdash/orders machine tests.
  transitionWithinTx = (
    req: TransitionRequest,
    _tx: Database,
  ): Promise<DeferredTransitionResult> => {
    this.withinTxCalls.push(req);
    this.calls.push(req);
    if (this.throwOnWithinTx !== null) return Promise.reject(this.throwOnWithinTx);
    if (this.throwError !== null) return Promise.reject(this.throwError);
    const key = `${req.orderId}:${DRIVER_USER_ID}`;
    const existing = this.orders.rows.get(key);
    const fromStatus = existing?.status ?? 'driver_assigned';
    const toStatus = nextStatusForEvent(req.event);
    if (existing !== undefined) {
      this.orders.rows.set(key, { ...existing, status: toStatus });
    }
    return Promise.resolve({
      result: { orderId: req.orderId, fromStatus, toStatus, occurredAt: PIN_NOW },
      deferredEvent: new OrderTransitionedEvent({
        eventId: '01935f3d-0000-7000-8000-00000000e001',
        orderId: req.orderId,
        fromStatus,
        toStatus,
        event: req.event,
        actor: req.actor,
        occurredAt: PIN_NOW,
      }),
    });
  };

  emitDeferred = (event: OrderTransitionedEvent): void => {
    this.emitDeferredCalls.push(event);
  };
}

interface Rig {
  readonly service: DriverOrdersService;
  readonly orders: FakeOrdersRepo;
  readonly orderItems: FakeOrderItemsRepo;
  readonly orderEvents: FakeOrderEventsRepo;
  readonly users: FakeUsersRepo;
  readonly dispensaries: FakeDispensariesRepo;
  readonly drivers: FakeDriversRepo;
  readonly dispatchOffers: FakeDispatchOffersRepo;
  readonly inventory: FakeInventoryRepo;
  readonly transitions: FakeOrderTransitionService;
}

function makeRig(): Rig {
  const orders = new FakeOrdersRepo();
  const orderItems = new FakeOrderItemsRepo();
  const orderEvents = new FakeOrderEventsRepo();
  const users = new FakeUsersRepo();
  const dispensaries = new FakeDispensariesRepo();
  const drivers = new FakeDriversRepo();
  const dispatchOffers = new FakeDispatchOffersRepo();
  const inventory = new FakeInventoryRepo();
  const transitions = new FakeOrderTransitionService(orders);
  const scoped: DriverOrdersScopedRepos = {
    orders: orders as unknown as OrdersRepository,
    orderItems: orderItems as unknown as OrderItemsRepository,
    orderEvents: orderEvents as unknown as OrderEventsRepository,
    users: users as unknown as UsersRepository,
    dispensaries: dispensaries as unknown as DispensariesRepository,
    drivers: drivers as unknown as DriversRepository,
    dispatchOffers: dispatchOffers as unknown as DispatchOffersRepository,
    inventory: inventory as unknown as OrderInventoryRestorationsRepository,
  };
  const service = new DriverOrdersService(
    FAKE_DB,
    () => scoped,
    transitions as unknown as OrderTransitionService,
  );
  return {
    service,
    orders,
    orderItems,
    orderEvents,
    users,
    dispensaries,
    drivers,
    dispatchOffers,
    inventory,
    transitions,
  };
}

function seedHappyPath(rig: Rig, orderOverrides: Partial<Order> = {}): void {
  rig.orders.seed(makeOrder(orderOverrides));
  rig.users.seed(makeCustomer());
  rig.dispensaries.seed(makeDispensary());
}

describe('DriverOrdersService.getForDriver', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('returns the hydrated projection with initialed last name and masked phone', async () => {
    seedHappyPath(rig);

    const result = await rig.service.getForDriver(DRIVER_USER_ID, ORDER_ID);

    expect(result.order.id).toBe(ORDER_ID);
    expect(result.customer).toEqual({
      firstName: 'Sam',
      lastName: 'J.',
      maskedPhone: '••• ••• 4321',
    });
    expect(result.dropoff).toEqual({
      line1: '345 Park Ave',
      line2: 'Apt 4B',
      city: 'St Paul',
      state: 'MN',
      postalCode: '55102',
      latitude: 44.953,
      longitude: -93.094,
      instructions: 'Leave with doorman',
    });
    expect(result.dispensary.id).toBe(DISPENSARY_ID);
    expect(result.idScan).toEqual({ passed: false, verificationId: null, scannedAt: null });
  });

  it('throws NotFoundError for an unknown id (or cross-driver id — same response)', async () => {
    // Cross-driver lookups return null from the repo; the service does
    // NOT distinguish them from missing rows. A probing driver gets a
    // 404 either way.
    await expect(rig.service.getForDriver(DRIVER_USER_ID, ORDER_ID)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('throws NotFoundError when the customer row is missing', async () => {
    rig.orders.seed(makeOrder());
    rig.dispensaries.seed(makeDispensary());
    // no users.seed

    await expect(rig.service.getForDriver(DRIVER_USER_ID, ORDER_ID)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('throws NotFoundError when the dispensary row is missing', async () => {
    rig.orders.seed(makeOrder());
    rig.users.seed(makeCustomer());
    // no dispensaries.seed

    await expect(rig.service.getForDriver(DRIVER_USER_ID, ORDER_ID)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe('DriverOrdersService.confirmPickup', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('transitions to en_route_pickup with the driver-supplied location payload', async () => {
    seedHappyPath(rig);
    const location = {
      latitude: 44.978,
      longitude: -93.265,
      accuracyMeters: 7.5,
      capturedAt: '2026-05-15T20:31:00.000Z',
    };

    const result = await rig.service.confirmPickup(DRIVER_USER_ID, ORDER_ID, { location });

    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]).toEqual({
      orderId: ORDER_ID,
      event: 'DRIVER_EN_ROUTE_PICKUP',
      actor: { userId: DRIVER_USER_ID, role: 'driver' },
      payload: { location },
    });
    expect(result.order.status).toBe('en_route_pickup');
  });

  it('throws NotFoundError without calling transition when the driver does not own the order', async () => {
    // No seed → repo returns null → NotFoundError before transition.
    await expect(
      rig.service.confirmPickup(DRIVER_USER_ID, ORDER_ID, { location: null }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('propagates a ConflictError from the state-machine guard inside OrderTransitionService', async () => {
    seedHappyPath(rig);
    rig.transitions.throwError = new ConflictError(
      'ORDER_STATE_INVALID',
      'order is in status delivered, expected one of [driver_assigned, en_route_pickup]',
      { orderId: ORDER_ID },
    );

    const promise = rig.service.confirmPickup(DRIVER_USER_ID, ORDER_ID, { location: null });

    await expect(promise).rejects.toBeInstanceOf(ConflictError);
    await expect(promise).rejects.toMatchObject({
      code: 'ORDER_STATE_INVALID',
      statusCode: 409,
    });
  });

  it('accepts a null location and forwards it on the event payload', async () => {
    // Location-denied edge case — the audit row still records the
    // denial via `payload.location: null`.
    seedHappyPath(rig);

    await rig.service.confirmPickup(DRIVER_USER_ID, ORDER_ID, { location: null });

    expect(rig.transitions.calls[0]?.payload).toEqual({ location: null });
  });
});

describe('DriverOrdersService.confirmDeparture', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('transitions to en_route_dropoff with the driver-supplied location payload', async () => {
    seedHappyPath(rig, { status: 'picked_up' });
    const location = {
      latitude: 44.978,
      longitude: -93.265,
      accuracyMeters: 6.0,
      capturedAt: '2026-05-15T20:40:00.000Z',
    };

    const result = await rig.service.confirmDeparture(DRIVER_USER_ID, ORDER_ID, { location });

    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]).toEqual({
      orderId: ORDER_ID,
      event: 'DRIVER_EN_ROUTE_DROPOFF',
      actor: { userId: DRIVER_USER_ID, role: 'driver' },
      payload: { location },
    });
    expect(result.order.status).toBe('en_route_dropoff');
  });

  it('throws NotFoundError without calling transition when the driver does not own the order', async () => {
    await expect(
      rig.service.confirmDeparture(DRIVER_USER_ID, ORDER_ID, { location: null }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('propagates a 409 ConflictError from the state-machine guard (wrong from-state)', async () => {
    seedHappyPath(rig, { status: 'driver_assigned' });
    rig.transitions.throwError = new ConflictError(
      'ORDER_STATE_INVALID',
      'order is in status driver_assigned, expected one of [picked_up, en_route_dropoff]',
      { orderId: ORDER_ID },
    );

    await expect(
      rig.service.confirmDeparture(DRIVER_USER_ID, ORDER_ID, { location: null }),
    ).rejects.toMatchObject({ code: 'ORDER_STATE_INVALID', statusCode: 409 });
  });

  it('accepts a null location and forwards it on the event payload', async () => {
    seedHappyPath(rig, { status: 'picked_up' });

    await rig.service.confirmDeparture(DRIVER_USER_ID, ORDER_ID, { location: null });

    expect(rig.transitions.calls[0]?.payload).toEqual({ location: null });
  });
});

describe('DriverOrdersService.confirmArrival', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('transitions to arrived_at_dropoff with the driver-supplied location payload', async () => {
    seedHappyPath(rig, { status: 'en_route_dropoff' });
    const location = {
      latitude: 44.953,
      longitude: -93.094,
      accuracyMeters: 9.0,
      capturedAt: '2026-05-15T20:58:00.000Z',
    };

    const result = await rig.service.confirmArrival(DRIVER_USER_ID, ORDER_ID, { location });

    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]).toEqual({
      orderId: ORDER_ID,
      event: 'DRIVER_ARRIVED',
      actor: { userId: DRIVER_USER_ID, role: 'driver' },
      payload: { location },
    });
    expect(result.order.status).toBe('arrived_at_dropoff');
  });

  it('throws NotFoundError without calling transition when the driver does not own the order', async () => {
    await expect(
      rig.service.confirmArrival(DRIVER_USER_ID, ORDER_ID, { location: null }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('propagates a 409 ConflictError from the state-machine guard (wrong from-state)', async () => {
    seedHappyPath(rig, { status: 'picked_up' });
    rig.transitions.throwError = new ConflictError(
      'ORDER_STATE_INVALID',
      'order is in status picked_up, expected one of [en_route_dropoff, arrived_at_dropoff]',
      { orderId: ORDER_ID },
    );

    await expect(
      rig.service.confirmArrival(DRIVER_USER_ID, ORDER_ID, { location: null }),
    ).rejects.toMatchObject({ code: 'ORDER_STATE_INVALID', statusCode: 409 });
  });
});

describe('DriverOrdersService.confirmDelivery', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('transitions to delivered with location + notes payload and sets deliveredAt', async () => {
    seedHappyPath(rig, {
      status: 'en_route_dropoff',
      deliveryIdScanPassed: true,
      deliveryIdScanRef: 'veriff-session-001',
      deliveryIdScanAt: new Date('2026-05-15T20:55:00.000Z'),
    });
    const location = {
      latitude: 44.953,
      longitude: -93.094,
      accuracyMeters: 11.0,
      capturedAt: '2026-05-15T21:02:00.000Z',
    };

    const result = await rig.service.confirmDelivery(
      DRIVER_USER_ID,
      ORDER_ID,
      { location, notes: 'Handed to recipient at door' },
      PIN_NOW,
    );

    expect(rig.transitions.calls).toHaveLength(1);
    const call = rig.transitions.calls[0];
    expect(call?.orderId).toBe(ORDER_ID);
    expect(call?.event).toBe('DRIVER_DELIVERED');
    expect(call?.actor).toEqual({ userId: DRIVER_USER_ID, role: 'driver' });
    expect(call?.payload).toEqual({ location, notes: 'Handed to recipient at door' });
    expect(result.order.status).toBe('delivered');
  });

  it('throws NotFoundError without calling transition when the driver does not own the order', async () => {
    await expect(
      rig.service.confirmDelivery(DRIVER_USER_ID, ORDER_ID, { location: null, notes: null }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('propagates COMPLIANCE_ID_SCAN_REQUIRED from the repo gate as a 409 ConflictError', async () => {
    // The repo's ID-scan gate (`delivered` requires
    // `delivery_id_scan_passed = true`) is what throws. The service
    // must not swallow or transform it — the iOS client distinguishes
    // this code from a generic 409 to route the user back to the scan
    // screen rather than the dropoff screen.
    seedHappyPath(rig, { status: 'en_route_dropoff' });
    rig.transitions.throwError = new ConflictError(
      'COMPLIANCE_ID_SCAN_REQUIRED',
      `order ${ORDER_ID} cannot transition to delivered without a successful ID scan`,
      { orderId: ORDER_ID },
    );

    const promise = rig.service.confirmDelivery(
      DRIVER_USER_ID,
      ORDER_ID,
      { location: null, notes: null },
      PIN_NOW,
    );

    await expect(promise).rejects.toBeInstanceOf(ConflictError);
    await expect(promise).rejects.toMatchObject({
      code: 'COMPLIANCE_ID_SCAN_REQUIRED',
      statusCode: 409,
    });
  });
});

describe('DriverOrdersService.cancelDelivery', () => {
  const LOCATION = {
    latitude: 44.978,
    longitude: -93.265,
    accuracyMeters: 8.0,
    capturedAt: '2026-05-15T20:35:00.000Z',
  };

  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('locks the driver, fires DRIVER_CANCELED, releases the offer, frees the driver, emits after the tx', async () => {
    rig.drivers.row = makeDriver();

    const result = await rig.service.cancelDelivery(
      DRIVER_USER_ID,
      ORDER_ID,
      { location: LOCATION, reason: 'car trouble' },
      PIN_NOW,
    );

    expect(result).toEqual({ orderId: ORDER_ID, status: 'awaiting_driver' });

    expect(rig.drivers.lockedIds).toEqual([DRIVER_ID]);

    expect(rig.transitions.withinTxCalls).toHaveLength(1);
    expect(rig.transitions.withinTxCalls[0]).toEqual({
      orderId: ORDER_ID,
      event: 'DRIVER_CANCELED',
      actor: { userId: DRIVER_USER_ID, role: 'driver' },
      patch: { driverId: null },
      reason: 'driver canceled before pickup',
      payload: { reason: 'car trouble', location: LOCATION, driverId: DRIVER_ID },
    });

    // Without this flip the dispatch orchestrator sees an accepted
    // history row and strands the order in awaiting_driver forever.
    expect(rig.dispatchOffers.releaseCalls).toEqual([
      {
        orderId: ORDER_ID,
        driverId: DRIVER_ID,
        now: PIN_NOW,
        reason: 'driver_canceled_after_accept',
      },
    ]);

    expect(rig.drivers.releaseCalls).toEqual([
      { id: DRIVER_ID, orderId: ORDER_ID, status: 'online' },
    ]);
    expect(rig.drivers.row?.currentOrderId).toBeNull();
    expect(rig.drivers.row?.currentStatus).toBe('online');

    expect(rig.transitions.emitDeferredCalls).toHaveLength(1);
    expect(rig.transitions.emitDeferredCalls[0]?.toStatus).toBe('awaiting_driver');
    expect(rig.transitions.emitDeferredCalls[0]?.event).toBe('DRIVER_CANCELED');
  });

  it('throws NotFoundError when the JWT user has no drivers row — nothing fired', async () => {
    rig.drivers.row = null;

    await expect(
      rig.service.cancelDelivery(DRIVER_USER_ID, ORDER_ID, { location: null, reason: null }),
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(rig.transitions.withinTxCalls).toHaveLength(0);
    expect(rig.dispatchOffers.releaseCalls).toHaveLength(0);
    expect(rig.transitions.emitDeferredCalls).toHaveLength(0);
  });

  it('throws 409 DRIVER_ORDER_NOT_ACTIVE when the order is not the driver’s active delivery', async () => {
    // Stale tab: the driver already canceled (or the order was
    // reassigned) and current_order_id points elsewhere.
    rig.drivers.row = makeDriver({ currentOrderId: '01935f3d-0000-7000-8000-0000000000ff' });

    const promise = rig.service.cancelDelivery(DRIVER_USER_ID, ORDER_ID, {
      location: null,
      reason: null,
    });

    await expect(promise).rejects.toBeInstanceOf(DriverError);
    await expect(promise).rejects.toMatchObject({
      code: 'DRIVER_ORDER_NOT_ACTIVE',
      statusCode: 409,
    });

    expect(rig.transitions.withinTxCalls).toHaveLength(0);
    expect(rig.dispatchOffers.releaseCalls).toHaveLength(0);
    expect(rig.drivers.setStatusCalls).toHaveLength(0);
    expect(rig.drivers.releaseCalls).toHaveLength(0);
  });

  it('propagates the 422 machine rejection after pickup and mutates nothing downstream', async () => {
    // Cannabis already in the car — the machine has no DRIVER_CANCELED
    // edge from picked_up. The transition throw aborts the tx body
    // before the offer release / driver free steps run.
    rig.drivers.row = makeDriver({ currentStatus: 'en_route_dropoff' });
    rig.transitions.throwOnWithinTx = OrderError.invalidTransition('picked_up', 'DRIVER_CANCELED');

    const promise = rig.service.cancelDelivery(DRIVER_USER_ID, ORDER_ID, {
      location: null,
      reason: 'changed my mind',
    });

    await expect(promise).rejects.toBeInstanceOf(OrderError);
    await expect(promise).rejects.toMatchObject({
      code: 'ORDER_INVALID_TRANSITION',
      statusCode: 422,
    });

    expect(rig.dispatchOffers.releaseCalls).toHaveLength(0);
    expect(rig.drivers.releaseCalls).toHaveLength(0);
    expect(rig.drivers.setStatusCalls).toHaveLength(0);
    expect(rig.transitions.emitDeferredCalls).toHaveLength(0);
  });
});

describe('DriverOrdersService driver custody (audit C-1)', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('depart flips the driver to en_route_dropoff in the same tx and emits after commit', async () => {
    seedHappyPath(rig, { status: 'picked_up' });
    rig.drivers.row = makeDriver({ currentStatus: 'en_route_pickup' });

    await rig.service.confirmDeparture(DRIVER_USER_ID, ORDER_ID, { location: null });

    expect(rig.drivers.lockedIds).toEqual([DRIVER_ID]);
    expect(rig.transitions.withinTxCalls.map((c) => c.event)).toEqual(['DRIVER_EN_ROUTE_DROPOFF']);
    expect(rig.drivers.setStatusCalls).toEqual([{ id: DRIVER_ID, status: 'en_route_dropoff' }]);
    expect(rig.drivers.releaseCalls).toHaveLength(0);
    expect(rig.transitions.emitDeferredCalls.map((e) => e.toStatus)).toEqual(['en_route_dropoff']);
  });

  it('delivery releases the driver to online and counts the delivery', async () => {
    seedHappyPath(rig, { status: 'id_scan_passed', deliveryIdScanPassed: true });
    rig.drivers.row = makeDriver({ currentStatus: 'en_route_dropoff' });

    await rig.service.confirmDelivery(
      DRIVER_USER_ID,
      ORDER_ID,
      { location: null, notes: null },
      PIN_NOW,
    );

    expect(rig.drivers.releaseCalls).toEqual([
      { id: DRIVER_ID, orderId: ORDER_ID, status: 'online' },
    ]);
    expect(rig.drivers.row?.currentOrderId).toBeNull();
    expect(rig.drivers.row?.currentStatus).toBe('online');
    expect(rig.drivers.incrementCalls).toEqual([DRIVER_ID]);
    expect(rig.transitions.emitDeferredCalls.map((e) => e.toStatus)).toEqual(['delivered']);
  });

  it('a refused delivery leaves the driver holding the order (no release)', async () => {
    seedHappyPath(rig, { status: 'id_scan_passed' });
    rig.drivers.row = makeDriver({ currentStatus: 'en_route_dropoff' });
    rig.transitions.throwError = new ConflictError('COMPLIANCE_ID_SCAN_REQUIRED', 'no scan', {});

    await expect(
      rig.service.confirmDelivery(
        DRIVER_USER_ID,
        ORDER_ID,
        { location: null, notes: null },
        PIN_NOW,
      ),
    ).rejects.toBeInstanceOf(ConflictError);

    expect(rig.drivers.releaseCalls).toHaveLength(0);
    expect(rig.drivers.row?.currentOrderId).toBe(ORDER_ID);
    expect(rig.transitions.emitDeferredCalls).toHaveLength(0);
  });

  it('a driver row that no longer holds the order is not touched, the order still transitions', async () => {
    seedHappyPath(rig, { status: 'id_scan_passed', deliveryIdScanPassed: true });
    rig.drivers.row = makeDriver({ currentOrderId: null, currentStatus: 'online' });

    await rig.service.confirmDelivery(
      DRIVER_USER_ID,
      ORDER_ID,
      { location: null, notes: null },
      PIN_NOW,
    );

    expect(rig.transitions.withinTxCalls.map((c) => c.event)).toEqual(['DRIVER_DELIVERED']);
    expect(rig.drivers.releaseCalls).toHaveLength(0);
    expect(rig.drivers.incrementCalls).toHaveLength(0);
  });
});

describe('DriverOrdersService.confirmDelivery sale-hours gate (audit H-4)', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('refuses delivery outside the effective sale window with COMPLIANCE_HOURS_VIOLATION', async () => {
    seedHappyPath(rig, { status: 'id_scan_passed', deliveryIdScanPassed: true });
    rig.drivers.row = makeDriver({ currentStatus: 'en_route_dropoff' });

    const promise = rig.service.confirmDelivery(
      DRIVER_USER_ID,
      ORDER_ID,
      { location: null, notes: null },
      CLOSED_NOW,
    );

    await expect(promise).rejects.toMatchObject({
      code: 'COMPLIANCE_HOURS_VIOLATION',
      statusCode: 422,
    });
    expect(rig.transitions.calls).toHaveLength(0);
    expect(rig.drivers.releaseCalls).toHaveLength(0);
  });

  it('honours a dispensary that narrows the statutory window', async () => {
    const narrow = { open: '10:00', close: '18:00' };
    rig.orders.seed(makeOrder({ status: 'id_scan_passed', deliveryIdScanPassed: true }));
    rig.users.seed(makeCustomer());
    rig.dispensaries.seed(
      makeDispensary({
        hoursJson: {
          mon: narrow,
          tue: narrow,
          wed: narrow,
          thu: narrow,
          fri: narrow,
          sat: narrow,
          sun: narrow,
        },
      }),
    );

    // 19:00 CDT: legal statewide, but after this dispensary's close.
    await expect(
      rig.service.confirmDelivery(
        DRIVER_USER_ID,
        ORDER_ID,
        { location: null, notes: null },
        new Date('2026-05-16T00:00:00.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'COMPLIANCE_HOURS_VIOLATION' });
  });

  it('treats a missing dispensary row as closed', async () => {
    rig.orders.seed(makeOrder({ status: 'id_scan_passed', deliveryIdScanPassed: true }));
    rig.users.seed(makeCustomer());

    await expect(
      rig.service.confirmDelivery(
        DRIVER_USER_ID,
        ORDER_ID,
        { location: null, notes: null },
        PIN_NOW,
      ),
    ).rejects.toMatchObject({ code: 'COMPLIANCE_HOURS_VIOLATION' });
  });
});

describe('DriverOrdersService.returnToStore (audit H-12)', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('fires DRIVER_RETURNED, restocks, releases the driver, emits after commit', async () => {
    seedHappyPath(rig, { status: 'id_scan_failed' });
    rig.drivers.row = makeDriver({ currentStatus: 'en_route_dropoff' });

    const result = await rig.service.returnToStore(DRIVER_USER_ID, ORDER_ID, {
      reason: 'recipient could not show a valid ID',
    });

    expect(rig.transitions.withinTxCalls).toEqual([
      {
        orderId: ORDER_ID,
        event: 'DRIVER_RETURNED',
        actor: { userId: DRIVER_USER_ID, role: 'driver' },
        reason: 'recipient could not show a valid ID',
        payload: { reason: 'recipient could not show a valid ID', location: null },
      },
    ]);
    expect(rig.inventory.calls).toEqual([{ orderId: ORDER_ID, toStatus: 'returned_to_store' }]);
    expect(rig.drivers.releaseCalls).toEqual([
      { id: DRIVER_ID, orderId: ORDER_ID, status: 'online' },
    ]);
    expect(rig.transitions.emitDeferredCalls.map((e) => e.toStatus)).toEqual(['returned_to_store']);
    expect(result.order.status).toBe('returned_to_store');
  });

  it('a machine rejection restocks nothing and frees nobody', async () => {
    seedHappyPath(rig, { status: 'en_route_dropoff' });
    rig.drivers.row = makeDriver({ currentStatus: 'en_route_dropoff' });
    rig.transitions.throwOnWithinTx = OrderError.invalidTransition(
      'en_route_dropoff',
      'DRIVER_RETURNED',
    );

    await expect(
      rig.service.returnToStore(DRIVER_USER_ID, ORDER_ID, { reason: 'x' }),
    ).rejects.toMatchObject({ code: 'ORDER_INVALID_TRANSITION' });

    expect(rig.inventory.calls).toHaveLength(0);
    expect(rig.drivers.releaseCalls).toHaveLength(0);
    expect(rig.transitions.emitDeferredCalls).toHaveLength(0);
  });

  it('404s for an order the driver does not hold', async () => {
    await expect(
      rig.service.returnToStore(DRIVER_USER_ID, ORDER_ID, { reason: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(rig.transitions.withinTxCalls).toHaveLength(0);
  });
});
