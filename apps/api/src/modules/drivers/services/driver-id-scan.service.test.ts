/**
 * Unit tests for DriverIdScanService — the Veriff handoff orchestration.
 *
 * Production code under test routes every order-state mutation through
 * OrderTransitionService.transition() (XState event names + actor +
 * patch). Veriff session creation is unconditional once the driver
 * owns the order; subsequent transitions are conditional on the
 * order's current status:
 *
 *   arrived_at_dropoff → DRIVER_ID_SCAN_STARTED → id_scan_pending
 *   id_scan_failed     → DRIVER_ID_SCAN_RETRY   → id_scan_pending
 *   id_scan_pending    → idempotent re-tap (orders.update, no transition)
 *
 * Submit-result and webhook-delivery converge on `applyDecision`, which
 * is purely idempotent at the ageVerifications row (unique on
 * provider+session_id) and short-circuits the transition when the order
 * already reflects the decision.
 */
import { nextOrderState, OrderError } from '@dankdash/orders';
import { ConflictError, NotFoundError } from '@dankdash/types';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DriverIdScanService,
  ID_SCAN_ATTEMPTS_EXHAUSTED_REASON,
  MAX_FAILED_ID_SCAN_ATTEMPTS,
  type DriverIdScanScopedRepos,
} from './driver-id-scan.service.js';
import type {
  OrderTransitionService,
  TransitionRequest,
  TransitionResult,
} from '../../orders/order-transition.service.js';
import type {
  VeriffClient,
  VeriffDecision,
  VeriffDecisionPerson,
} from '../../identity-verification/veriff.client.js';
import type {
  AgeVerification,
  AgeVerificationsRepository,
  Database,
  DispensariesRepository,
  Dispensary,
  NewOrder,
  Order,
  OrdersRepository,
  User,
  UsersRepository,
} from '@dankdash/db';

const DRIVER_USER_ID = '01935f3d-0000-7000-8000-000000000a01';
const ORDER_ID = '01935f3d-0000-7000-8000-000000000a10';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-000000000a20';
const ADDRESS_ID = '01935f3d-0000-7000-8000-000000000a30';
const CUSTOMER_ID = '01935f3d-0000-7000-8000-000000000a40';
const VERIFICATION_ID = '01935f3d-0000-7000-8000-000000000aa0';
const SESSION_URL = 'https://magic.veriff.me/v/01935f3d-0000-7000-8000-000000000aa0';
const SESSION_TOKEN = 'tok_test_01935f3d_aa0';
const WEBHOOK_BASE_URL = 'https://api.dankdash.com';
const FAKE_DB = {} as Database;
/** 16:00 America/Chicago (CDT) — inside the seeded 09:00–21:00 window. */
const OPEN_CLOCK = new Date('2026-05-15T21:00:00.000Z');
/** 03:00 America/Chicago (CDT) — inside MN's statutory 02:00–08:00 closure. */
const CLOSED_CLOCK = new Date('2026-05-16T08:00:00.000Z');

/** Document data that matches the seeded customer (Sam Jenkins, adult). */
const SAM_DOCUMENT = { firstName: 'SAM', lastName: 'JENKINS', dateOfBirth: '1996-01-01' } as const;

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
    status: 'arrived_at_dropoff',
    statusChangedAt: new Date('2026-05-15T20:30:00.000Z'),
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
    preppingAt: null,
    preparedAt: new Date('2026-05-15T18:30:00.000Z'),
    awaitingDriverAt: null,
    dispatchFailedAt: null,
    driverAssignedAt: null,
    enRoutePickupAt: null,
    pickedUpAt: new Date('2026-05-15T19:30:00.000Z'),
    enRouteDropoffAt: null,
    arrivedAtDropoffAt: new Date('2026-05-15T20:30:00.000Z'),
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
    updatedAt: new Date('2026-05-15T20:30:00.000Z'),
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

class FakeOrdersRepo implements Pick<
  OrdersRepository,
  'findByIdForDriver' | 'findById' | 'findByDeliveryIdScanRef' | 'update'
> {
  public rows = new Map<string, Order>();
  public rowsByRef = new Map<string, Order>();
  public findByIdForDriverCalls: { orderId: string; driverUserId: string }[] = [];
  public findByIdCalls: string[] = [];
  public findByRefCalls: string[] = [];
  public updateCalls: { id: string; patch: Partial<Omit<NewOrder, 'id' | 'createdAt'>> }[] = [];

  seedForDriver(row: Order): void {
    this.rows.set(`${row.id}:${row.driverId ?? ''}`, row);
    this.rows.set(row.id, row);
    if (row.deliveryIdScanRef !== null) this.rowsByRef.set(row.deliveryIdScanRef, row);
  }

  findByIdForDriver(orderId: string, driverUserId: string): Promise<Order | null> {
    this.findByIdForDriverCalls.push({ orderId, driverUserId });
    return Promise.resolve(this.rows.get(`${orderId}:${driverUserId}`) ?? null);
  }

  findById(id: string): Promise<Order | null> {
    this.findByIdCalls.push(id);
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  findByDeliveryIdScanRef(ref: string): Promise<Order | null> {
    this.findByRefCalls.push(ref);
    return Promise.resolve(this.rowsByRef.get(ref) ?? null);
  }

  /** Move the stored order (both lookup keys) to a new status. */
  setStatus(id: string, status: Order['status'], patch: Partial<Order> = {}): void {
    const existing = this.rows.get(id);
    if (existing === undefined) throw new TypeError(`order ${id} not seeded`);
    const next: Order = {
      ...existing,
      ...patch,
      status,
      statusChangedAt: new Date('2026-05-15T21:00:00.000Z'),
    };
    this.rows.set(id, next);
    if (existing.driverId !== null) this.rows.set(`${id}:${existing.driverId}`, next);
  }

  update(id: string, patch: Partial<Omit<NewOrder, 'id' | 'createdAt'>>): Promise<Order | null> {
    this.updateCalls.push({ id, patch });
    const existing = this.rows.get(id);
    if (existing === undefined) return Promise.resolve(null);
    const next: Order = { ...existing, ...patch, updatedAt: new Date() } as Order;
    this.rows.set(id, next);
    if (existing.driverId !== null) this.rows.set(`${id}:${existing.driverId}`, next);
    return Promise.resolve(next);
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

type RecordDecisionInput = Parameters<AgeVerificationsRepository['recordDecision']>[0];

/**
 * In-memory age_verifications with the repository's upsert semantics: one
 * row per provider session, rewritten only while it is non-final.
 */
class FakeAgeVerificationsRepo implements Pick<
  AgeVerificationsRepository,
  'recordDecision' | 'countFailedForOrder'
> {
  /** Every recordDecision call, in order (including no-op repeats). */
  public records: RecordDecisionInput[] = [];
  /** Current row per provider session id. */
  public rows = new Map<string, AgeVerification>();
  /** When set, countFailedForOrder returns this instead of counting rows. */
  public failedCount: number | null = null;

  countFailedForOrder(orderId: string): Promise<number> {
    if (this.failedCount !== null) return Promise.resolve(this.failedCount);
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.orderId === orderId && !row.passed) count += 1;
    }
    return Promise.resolve(count);
  }

  /** Seed a row as if an earlier session had already been decided. */
  seedRow(input: RecordDecisionInput): void {
    this.rows.set(input.providerSessionId, this.toRow(input));
  }

  recordDecision(input: RecordDecisionInput): Promise<AgeVerification> {
    this.records.push(input);
    const existing = this.rows.get(input.providerSessionId);
    if (existing?.decisionFinal === true) return Promise.resolve(existing);
    const row = this.toRow(input, existing?.id);
    this.rows.set(input.providerSessionId, row);
    return Promise.resolve(row);
  }

  private toRow(input: RecordDecisionInput, id?: string): AgeVerification {
    return {
      id: id ?? input.id ?? `av_${(this.rows.size + 1).toString()}`,
      userId: input.userId,
      context: input.context,
      orderId: input.orderId ?? null,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      passed: input.passed,
      passedAt: input.passedAt ?? null,
      failureReason: input.failureReason ?? null,
      scanImageKey: input.scanImageKey ?? null,
      selfieImageKey: input.selfieImageKey ?? null,
      documentDobValue: input.documentDobValue ?? null,
      decisionFinal: input.decisionFinal,
      createdAt: new Date('2026-05-15T21:00:00.000Z'),
    };
  }
}

const OPEN_HOURS = { open: '09:00', close: '21:00' };

class FakeDispensariesRepo implements Pick<DispensariesRepository, 'findById'> {
  public row: Dispensary | null = {
    id: DISPENSARY_ID,
    hoursJson: {
      mon: OPEN_HOURS,
      tue: OPEN_HOURS,
      wed: OPEN_HOURS,
      thu: OPEN_HOURS,
      fri: OPEN_HOURS,
      sat: OPEN_HOURS,
      sun: OPEN_HOURS,
    },
  } as Dispensary;

  findById(): Promise<Dispensary | null> {
    return Promise.resolve(this.row);
  }
}

class FakeVeriffClient {
  public createSessionCalls: Parameters<VeriffClient['createSession']>[0][] = [];
  public getDecisionCalls: string[] = [];
  public nextDecision: VeriffDecision = {
    type: 'approved',
    verificationId: VERIFICATION_ID,
    orderId: ORDER_ID,
    decisionAt: '2026-05-15T21:00:00.000Z',
    code: 9001,
    person: SAM_DOCUMENT,
  };

  createSession = (
    input: Parameters<VeriffClient['createSession']>[0],
  ): ReturnType<VeriffClient['createSession']> => {
    this.createSessionCalls.push(input);
    return Promise.resolve({
      verificationId: VERIFICATION_ID,
      sessionUrl: SESSION_URL,
      sessionToken: SESSION_TOKEN,
    });
  };

  getDecision = (verificationId: string): ReturnType<VeriffClient['getDecision']> => {
    this.getDecisionCalls.push(verificationId);
    return Promise.resolve(this.nextDecision);
  };
}

/**
 * Applies transitions with the real `@dankdash/orders` machine, so an
 * illegal edge rejects with the same OrderError the production service
 * raises under its row lock. `interleave` runs once just before the next
 * transition takes effect: a test uses it to settle the order the way a
 * concurrent delivery would between the service's unlocked read and the
 * lock.
 */
class FakeOrderTransitionService {
  public calls: TransitionRequest[] = [];
  public throwError: Error | null = null;
  public interleave: (() => void) | null = null;

  constructor(private readonly orders: FakeOrdersRepo) {}

  transition = (req: TransitionRequest): Promise<TransitionResult> => {
    this.calls.push(req);
    if (this.throwError !== null) return Promise.reject(this.throwError);
    const interleave = this.interleave;
    this.interleave = null;
    interleave?.();

    const driverKey = `${req.orderId}:${DRIVER_USER_ID}`;
    const existing = this.orders.rows.get(driverKey) ?? this.orders.rows.get(req.orderId);
    if (existing === undefined) {
      return Promise.reject(new Error(`fake transition: order ${req.orderId} not seeded`));
    }
    let toStatus: Order['status'];
    try {
      toStatus = nextOrderState(existing.status, req.event);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    this.orders.setStatus(req.orderId, toStatus, req.patch as Partial<Order> | undefined);
    return Promise.resolve({
      orderId: req.orderId,
      fromStatus: existing.status,
      toStatus,
      occurredAt: new Date(),
    });
  };
}

interface Rig {
  readonly service: DriverIdScanService;
  readonly orders: FakeOrdersRepo;
  readonly users: FakeUsersRepo;
  readonly ageVerifications: FakeAgeVerificationsRepo;
  readonly dispensaries: FakeDispensariesRepo;
  readonly veriff: FakeVeriffClient;
  readonly transitions: FakeOrderTransitionService;
  readonly clock: { now: Date };
}

function makeRig(): Rig {
  const orders = new FakeOrdersRepo();
  const users = new FakeUsersRepo();
  const ageVerifications = new FakeAgeVerificationsRepo();
  const dispensaries = new FakeDispensariesRepo();
  const veriff = new FakeVeriffClient();
  const transitions = new FakeOrderTransitionService(orders);
  const clock = { now: OPEN_CLOCK };
  const scoped: DriverIdScanScopedRepos = {
    orders: orders as unknown as OrdersRepository,
    users: users as unknown as UsersRepository,
    ageVerifications: ageVerifications as unknown as AgeVerificationsRepository,
    dispensaries: dispensaries as unknown as DispensariesRepository,
  };
  const service = new DriverIdScanService(
    FAKE_DB,
    () => scoped,
    veriff as unknown as VeriffClient,
    transitions as unknown as OrderTransitionService,
    { webhookBaseUrl: WEBHOOK_BASE_URL, clock: () => clock.now },
  );
  // The order's customer exists unless a test removes it.
  users.seed(makeCustomer());
  return { service, orders, users, ageVerifications, dispensaries, veriff, transitions, clock };
}

describe('DriverIdScanService.startSession', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('creates a Veriff session, transitions arrived_at_dropoff → id_scan_pending via DRIVER_ID_SCAN_STARTED, returns the session payload', async () => {
    rig.orders.seedForDriver(makeOrder());
    rig.users.seed(makeCustomer());

    const out = await rig.service.startSession(DRIVER_USER_ID, ORDER_ID);

    expect(rig.veriff.createSessionCalls).toHaveLength(1);
    const veriffCall = rig.veriff.createSessionCalls[0]!;
    expect(veriffCall.orderId).toBe(ORDER_ID);
    expect(veriffCall.callback).toBe(`${WEBHOOK_BASE_URL}/v1/webhooks/veriff`);
    expect(veriffCall.person).toEqual({ firstName: 'Sam', lastName: 'Jenkins' });

    expect(rig.transitions.calls).toHaveLength(1);
    const transition = rig.transitions.calls[0]!;
    expect(transition.orderId).toBe(ORDER_ID);
    expect(transition.event).toBe('DRIVER_ID_SCAN_STARTED');
    expect(transition.actor).toEqual({ userId: DRIVER_USER_ID, role: 'driver' });
    expect(transition.payload).toEqual({ verificationId: VERIFICATION_ID });
    expect(transition.patch).toEqual({ deliveryIdScanRef: VERIFICATION_ID });

    expect(out).toEqual({
      verificationId: VERIFICATION_ID,
      sessionUrl: SESSION_URL,
      sessionToken: SESSION_TOKEN,
    });
  });

  it('emits DRIVER_ID_SCAN_RETRY when the order is in id_scan_failed (re-arming after a failed pass)', async () => {
    rig.orders.seedForDriver(makeOrder({ status: 'id_scan_failed' }));
    rig.users.seed(makeCustomer());

    await rig.service.startSession(DRIVER_USER_ID, ORDER_ID);

    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('DRIVER_ID_SCAN_RETRY');
    expect(rig.transitions.calls[0]!.patch).toEqual({ deliveryIdScanRef: VERIFICATION_ID });
  });

  it('idempotent re-tap from id_scan_pending: patches deliveryIdScanRef directly with no transition', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: 'older-ref' }),
    );
    rig.users.seed(makeCustomer());

    await rig.service.startSession(DRIVER_USER_ID, ORDER_ID);

    // Veriff session creation still happens — the driver gets a fresh token.
    expect(rig.veriff.createSessionCalls).toHaveLength(1);
    // But no transition fires — the order is already in id_scan_pending.
    expect(rig.transitions.calls).toHaveLength(0);
    // Instead, the new verification id is patched onto the row.
    expect(rig.orders.updateCalls).toEqual([
      { id: ORDER_ID, patch: { deliveryIdScanRef: VERIFICATION_ID } },
    ]);
  });

  it('throws NotFoundError without calling Veriff when the driver does not own the order', async () => {
    rig.users.seed(makeCustomer());

    await expect(rig.service.startSession(DRIVER_USER_ID, ORDER_ID)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(rig.veriff.createSessionCalls).toHaveLength(0);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('throws NotFoundError when the customer row is missing', async () => {
    rig.orders.seedForDriver(makeOrder());
    rig.users.rows.clear();

    await expect(rig.service.startSession(DRIVER_USER_ID, ORDER_ID)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(rig.veriff.createSessionCalls).toHaveLength(0);
  });

  it('omits firstName/lastName when the customer has null name fields', async () => {
    rig.orders.seedForDriver(makeOrder());
    rig.users.seed(makeCustomer({ firstName: null, lastName: null }));

    await rig.service.startSession(DRIVER_USER_ID, ORDER_ID);

    expect(rig.veriff.createSessionCalls[0]!.person).toEqual({});
  });

  it('refuses a new session with 409 ID_SCAN_ATTEMPTS_EXHAUSTED after 3 failed attempts (M-24)', async () => {
    rig.orders.seedForDriver(makeOrder({ status: 'id_scan_failed' }));
    rig.ageVerifications.failedCount = MAX_FAILED_ID_SCAN_ATTEMPTS;

    const promise = rig.service.startSession(DRIVER_USER_ID, ORDER_ID);
    await expect(promise).rejects.toBeInstanceOf(ConflictError);
    await expect(promise).rejects.toMatchObject({
      code: 'ID_SCAN_ATTEMPTS_EXHAUSTED',
      statusCode: 409,
    });
    expect(rig.veriff.createSessionCalls).toHaveLength(0);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('still allows the third attempt after two failures', async () => {
    rig.orders.seedForDriver(makeOrder({ status: 'id_scan_failed' }));
    rig.ageVerifications.failedCount = MAX_FAILED_ID_SCAN_ATTEMPTS - 1;

    await rig.service.startSession(DRIVER_USER_ID, ORDER_ID);

    expect(rig.veriff.createSessionCalls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('DRIVER_ID_SCAN_RETRY');
  });
});

describe('DriverIdScanService server-side handoff checks (C-4, H-4)', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );
  });

  function approved(person: VeriffDecisionPerson | null): VeriffDecision {
    return {
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person,
    };
  }

  it('stores the document DOB on the passed audit row', async () => {
    await rig.service.applyWebhookDecision(approved(SAM_DOCUMENT));

    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: true,
      documentDobValue: '1996-01-01',
    });
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_PASSED');
  });

  it('fails an approved scan of an under-21 document', async () => {
    await rig.service.applyWebhookDecision(
      approved({ ...SAM_DOCUMENT, dateOfBirth: '2006-01-01' }),
    );

    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: false,
      passedAt: null,
      failureReason: 'handoff_underage',
      documentDobValue: '2006-01-01',
    });
    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
    expect(rig.transitions.calls[0]!.payload).toMatchObject({ reason: 'handoff_underage' });
    expect(rig.transitions.calls[0]!.patch).toEqual({ deliveryIdScanPassed: false });
  });

  it('fails an approved scan of someone else’s ID (name mismatch)', async () => {
    await rig.service.applyWebhookDecision(
      approved({ firstName: 'DEREK', lastName: 'OLSON', dateOfBirth: '1990-01-01' }),
    );

    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: false,
      failureReason: 'handoff_name_mismatch',
    });
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
  });

  it('fails closed when Veriff returns no person data', async () => {
    await rig.service.applyWebhookDecision(approved(null));

    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: false,
      failureReason: 'handoff_person_missing',
      documentDobValue: null,
    });
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
  });

  it('fails closed when the customer row has vanished', async () => {
    rig.users.rows.clear();
    await rig.service.applyWebhookDecision(approved(SAM_DOCUMENT));

    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: false,
      failureReason: 'handoff_recipient_name_missing',
    });
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
  });

  it('fails the handoff outside the sale window even though the ID verified (H-4)', async () => {
    rig.clock.now = CLOSED_CLOCK;
    await rig.service.applyWebhookDecision(approved(SAM_DOCUMENT));

    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: true,
      failureReason: null,
      documentDobValue: '1996-01-01',
    });
    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
    expect(rig.transitions.calls[0]!.payload).toMatchObject({ reason: 'outside_sale_hours' });
  });

  it('treats a missing dispensary row as closed', async () => {
    rig.dispensaries.row = null;
    await rig.service.applyWebhookDecision(approved(SAM_DOCUMENT));

    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
  });

  it('expired decisions record the audit row without a transition', async () => {
    await rig.service.applyWebhookDecision({
      type: 'expired',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: null,
    });

    expect(rig.ageVerifications.records[0]).toMatchObject({ passed: false, failureReason: null });
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('a decline for an order already passed is recorded but never re-transitions', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_passed', deliveryIdScanRef: VERIFICATION_ID }),
    );
    await rig.service.applyWebhookDecision({
      type: 'declined',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      reason: 'face_mismatch',
      code: 9102,
    });

    expect(rig.ageVerifications.records).toHaveLength(1);
    expect(rig.transitions.calls).toHaveLength(0);
  });
});

describe('DriverIdScanService.submitResult', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('approved happy path: records ageVerifications and transitions to id_scan_passed with the system actor', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );
    rig.veriff.nextDecision = {
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person: SAM_DOCUMENT,
    };

    await rig.service.submitResult(DRIVER_USER_ID, ORDER_ID, {
      verificationId: VERIFICATION_ID,
    });

    expect(rig.veriff.getDecisionCalls).toEqual([VERIFICATION_ID]);
    expect(rig.ageVerifications.records).toHaveLength(1);
    const av = rig.ageVerifications.records[0]!;
    expect(av.userId).toBe(CUSTOMER_ID);
    expect(av.context).toBe('delivery_handoff');
    expect(av.orderId).toBe(ORDER_ID);
    expect(av.provider).toBe('veriff');
    expect(av.providerSessionId).toBe(VERIFICATION_ID);
    expect(av.passed).toBe(true);
    expect(av.passedAt).toEqual(new Date('2026-05-15T21:00:00.000Z'));
    expect(av.failureReason).toBeNull();

    expect(rig.transitions.calls).toHaveLength(1);
    const transition = rig.transitions.calls[0]!;
    expect(transition.event).toBe('ID_SCAN_PASSED');
    // The driver is the relay — the canonical actor is system because the
    // decision is from Veriff, not the driver themselves.
    expect(transition.actor).toEqual({ role: 'system' });
    expect(transition.payload).toMatchObject({
      verificationId: VERIFICATION_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      relayActorUserId: DRIVER_USER_ID,
      relayActorRole: 'driver',
    });
    expect(transition.patch).toEqual({
      deliveryIdScanPassed: true,
      deliveryIdScanAt: new Date('2026-05-15T21:00:00.000Z'),
      deliveryIdScanRef: VERIFICATION_ID,
    });
  });

  it('throws NotFoundError without calling Veriff when the driver does not own the order', async () => {
    await expect(
      rig.service.submitResult(DRIVER_USER_ID, ORDER_ID, { verificationId: VERIFICATION_ID }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(rig.veriff.getDecisionCalls).toHaveLength(0);
  });

  it('throws ID_SCAN_VERIFICATION_MISMATCH when body.verificationId does not match the row', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: 'different-ref-id' }),
    );

    const promise = rig.service.submitResult(DRIVER_USER_ID, ORDER_ID, {
      verificationId: VERIFICATION_ID,
    });
    await expect(promise).rejects.toBeInstanceOf(ConflictError);
    await expect(promise).rejects.toMatchObject({
      code: 'ID_SCAN_VERIFICATION_MISMATCH',
      statusCode: 409,
    });
    expect(rig.veriff.getDecisionCalls).toHaveLength(0);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('declined decision transitions to id_scan_failed and records failureReason', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );
    rig.veriff.nextDecision = {
      type: 'declined',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      reason: 'face_mismatch',
      code: 9102,
    };

    await rig.service.submitResult(DRIVER_USER_ID, ORDER_ID, {
      verificationId: VERIFICATION_ID,
    });

    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: false,
      passedAt: null,
      failureReason: 'face_mismatch',
    });
    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
    expect(rig.transitions.calls[0]!.actor).toEqual({ role: 'system' });
    expect(rig.transitions.calls[0]!.patch).toEqual({ deliveryIdScanPassed: false });
  });
});

describe('DriverIdScanService.applyWebhookDecision', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
  });

  it('approved webhook: finds via decision.orderId, transitions with system actor and no relayActorUserId', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.ageVerifications.records).toHaveLength(1);
    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_PASSED');
    expect(rig.transitions.calls[0]!.actor).toEqual({ role: 'system' });
    expect(rig.transitions.calls[0]!.payload).toMatchObject({
      relayActorUserId: null,
      relayActorRole: 'system',
    });
  });

  it('approved webhook + order already in id_scan_passed: records the audit row but skips the transition', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_passed', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.ageVerifications.records).toHaveLength(1);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('declined webhook + order already in id_scan_failed: records the audit row but skips the transition', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_failed', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'declined',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      reason: 'face_mismatch',
      code: 9102,
    });

    expect(rig.ageVerifications.records).toHaveLength(1);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('webhook with verification id mismatching the order is dropped without writes', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: 'different-ref' }),
    );

    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.ageVerifications.records).toHaveLength(0);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('webhook with no matching order is logged + dropped', async () => {
    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.ageVerifications.records).toHaveLength(0);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('pending decision is a no-op (webhooks should not fire on pending, but the guard exists)', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'pending',
      verificationId: VERIFICATION_ID,
    });

    expect(rig.ageVerifications.records).toHaveLength(0);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('resubmission decision records the audit row but does not transition the order', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'resubmission',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      reason: 'blurry_document',
      code: 9103,
    });

    expect(rig.ageVerifications.records).toHaveLength(1);
    expect(rig.ageVerifications.records[0]).toMatchObject({
      passed: false,
      failureReason: 'blurry_document',
    });
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('webhook for an already-delivered order records audit but skips transition', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'delivered', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.ageVerifications.records).toHaveLength(1);
    expect(rig.transitions.calls).toHaveLength(0);
  });

  it('webhook with null decision.orderId falls back to the deliveryIdScanRef lookup', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: null,
      decisionAt: '2026-05-15T21:00:00.000Z',
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.orders.findByRefCalls).toEqual([VERIFICATION_ID]);
    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_PASSED');
  });

  it('declined webhook transitions to id_scan_failed with system actor', async () => {
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );

    await rig.service.applyWebhookDecision({
      type: 'declined',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: '2026-05-15T21:00:00.000Z',
      reason: 'face_mismatch',
      code: 9102,
    });

    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]!.event).toBe('ID_SCAN_FAILED');
    expect(rig.transitions.calls[0]!.actor).toEqual({ role: 'system' });
    expect(rig.transitions.calls[0]!.payload).toMatchObject({
      relayActorUserId: null,
      relayActorRole: 'system',
      reason: 'face_mismatch',
    });
  });
});

describe('DriverIdScanService non-final decisions and the attempt cap (M-24, C-4)', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );
  });

  const DECISION_AT = '2026-05-15T21:00:00.000Z';

  function resubmission(verificationId = VERIFICATION_ID): VeriffDecision {
    return {
      type: 'resubmission',
      verificationId,
      orderId: ORDER_ID,
      decisionAt: DECISION_AT,
      reason: 'blurry_document',
      code: 9103,
    };
  }

  function declined(verificationId: string): VeriffDecision {
    return {
      type: 'declined',
      verificationId,
      orderId: ORDER_ID,
      decisionAt: DECISION_AT,
      reason: 'face_mismatch',
      code: 9102,
    };
  }

  /** A failed session that ran earlier against this order. */
  function seedFailedSession(sessionId: string): void {
    rig.ageVerifications.seedRow({
      userId: CUSTOMER_ID,
      context: 'delivery_handoff',
      orderId: ORDER_ID,
      provider: 'veriff',
      providerSessionId: sessionId,
      passed: false,
      passedAt: null,
      failureReason: 'face_mismatch',
      documentDobValue: null,
      decisionFinal: true,
    });
  }

  function currentOrder(): Order {
    const row = rig.orders.rows.get(ORDER_ID);
    if (row === undefined) throw new TypeError('order missing');
    return row;
  }

  it('writes resubmission / expired rows as non-final and final decisions as final', async () => {
    await rig.service.applyWebhookDecision(resubmission());
    expect(rig.ageVerifications.records[0]).toMatchObject({ passed: false, decisionFinal: false });

    rig.veriff.nextDecision = declined(VERIFICATION_ID);
    await rig.service.submitResult(DRIVER_USER_ID, ORDER_ID, { verificationId: VERIFICATION_ID });
    expect(rig.ageVerifications.records[1]).toMatchObject({ passed: false, decisionFinal: true });
  });

  it('resubmission then approval on one session stores the pass and the DOB (C-4)', async () => {
    await rig.service.applyWebhookDecision(resubmission());
    expect(currentOrder().status).toBe('id_scan_pending');

    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: DECISION_AT,
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.ageVerifications.rows.size).toBe(1);
    expect(rig.ageVerifications.rows.get(VERIFICATION_ID)).toMatchObject({
      passed: true,
      passedAt: new Date(DECISION_AT),
      failureReason: null,
      documentDobValue: '1996-01-01',
      decisionFinal: true,
    });
    expect(await rig.ageVerifications.countFailedForOrder(ORDER_ID)).toBe(0);
    expect(currentOrder().status).toBe('id_scan_passed');
  });

  it('decline, retry, decline, retry, resubmission: the cap closes the scan and the order can be returned (M-24)', async () => {
    // Two declined sessions already moved the order through id_scan_failed
    // and back; the third session is pending.
    seedFailedSession('session-1');
    seedFailedSession('session-2');

    await rig.service.applyWebhookDecision(resubmission());

    expect(rig.transitions.calls).toHaveLength(1);
    const closing = rig.transitions.calls[0]!;
    expect(closing.event).toBe('ID_SCAN_FAILED');
    expect(closing.actor).toEqual({ role: 'system' });
    expect(closing.payload).toMatchObject({
      reason: ID_SCAN_ATTEMPTS_EXHAUSTED_REASON,
      failedAttempts: MAX_FAILED_ID_SCAN_ATTEMPTS,
      maxAttempts: MAX_FAILED_ID_SCAN_ATTEMPTS,
      verificationId: VERIFICATION_ID,
    });
    expect(closing.patch).toEqual({ deliveryIdScanPassed: false });
    expect(currentOrder().status).toBe('id_scan_failed');
    // The return route the 409 points the driver at is now legal.
    expect(nextOrderState(currentOrder().status, 'DRIVER_RETURNED')).toBe('returned_to_store');

    // And a new session is refused without another Veriff call.
    const promise = rig.service.startSession(DRIVER_USER_ID, ORDER_ID);
    await expect(promise).rejects.toMatchObject({ code: 'ID_SCAN_ATTEMPTS_EXHAUSTED' });
    expect(rig.veriff.createSessionCalls).toHaveLength(0);
  });

  it('a non-final decision below the cap leaves the order pending', async () => {
    seedFailedSession('session-1');

    await rig.service.applyWebhookDecision(resubmission());

    expect(rig.transitions.calls).toHaveLength(0);
    expect(currentOrder().status).toBe('id_scan_pending');
  });

  it('startSession on a pending order that already hit the cap fails the scan, then answers 409', async () => {
    seedFailedSession('session-1');
    seedFailedSession('session-2');
    seedFailedSession(VERIFICATION_ID);

    const promise = rig.service.startSession(DRIVER_USER_ID, ORDER_ID);
    await expect(promise).rejects.toBeInstanceOf(ConflictError);
    await expect(promise).rejects.toMatchObject({ code: 'ID_SCAN_ATTEMPTS_EXHAUSTED' });

    expect(rig.veriff.createSessionCalls).toHaveLength(0);
    expect(rig.transitions.calls).toHaveLength(1);
    expect(rig.transitions.calls[0]).toMatchObject({
      event: 'ID_SCAN_FAILED',
      actor: { role: 'system' },
      payload: {
        reason: ID_SCAN_ATTEMPTS_EXHAUSTED_REASON,
        relayActorUserId: DRIVER_USER_ID,
        relayActorRole: 'driver',
      },
    });
    expect(currentOrder().status).toBe('id_scan_failed');
    expect(nextOrderState(currentOrder().status, 'DRIVER_RETURNED')).toBe('returned_to_store');
  });

  it('a final row is never rewritten by a later decision for the same session', async () => {
    rig.veriff.nextDecision = declined(VERIFICATION_ID);
    await rig.service.submitResult(DRIVER_USER_ID, ORDER_ID, { verificationId: VERIFICATION_ID });

    await rig.service.applyWebhookDecision({
      type: 'approved',
      verificationId: VERIFICATION_ID,
      orderId: ORDER_ID,
      decisionAt: DECISION_AT,
      code: 9001,
      person: SAM_DOCUMENT,
    });

    expect(rig.ageVerifications.rows.get(VERIFICATION_ID)).toMatchObject({
      passed: false,
      failureReason: 'face_mismatch',
    });
    expect(currentOrder().status).toBe('id_scan_failed');
    expect(rig.transitions.calls).toHaveLength(1);
  });
});

describe('DriverIdScanService concurrent decisions (C-4)', () => {
  let rig: Rig;
  beforeEach(() => {
    rig = makeRig();
    rig.orders.seedForDriver(
      makeOrder({ status: 'id_scan_pending', deliveryIdScanRef: VERIFICATION_ID }),
    );
  });

  const APPROVED: VeriffDecision = {
    type: 'approved',
    verificationId: VERIFICATION_ID,
    orderId: ORDER_ID,
    decisionAt: '2026-05-15T21:00:00.000Z',
    code: 9001,
    person: SAM_DOCUMENT,
  };

  it('a decision that loses the race to an identical one is an idempotent no-op', async () => {
    // Both deliveries read id_scan_pending; the other one wins the lock.
    rig.transitions.interleave = () => {
      rig.orders.setStatus(ORDER_ID, 'id_scan_passed', { deliveryIdScanPassed: true });
    };

    await expect(rig.service.applyWebhookDecision(APPROVED)).resolves.toBeUndefined();
    expect(rig.orders.rows.get(ORDER_ID)?.status).toBe('id_scan_passed');
  });

  it('the SDK callback losing the race does not surface an error to the driver', async () => {
    rig.transitions.interleave = () => {
      rig.orders.setStatus(ORDER_ID, 'id_scan_passed', { deliveryIdScanPassed: true });
    };

    await expect(
      rig.service.submitResult(DRIVER_USER_ID, ORDER_ID, { verificationId: VERIFICATION_ID }),
    ).resolves.toBeUndefined();
  });

  it('still propagates a refusal while the order is pending', async () => {
    rig.transitions.throwError = OrderError.invalidTransition('id_scan_pending', 'ID_SCAN_PASSED');

    await expect(rig.service.applyWebhookDecision(APPROVED)).rejects.toMatchObject({
      code: 'ORDER_INVALID_TRANSITION',
    });
  });

  it('propagates errors that are not transition refusals', async () => {
    rig.transitions.throwError = new ConflictError('SOMETHING_ELSE', 'boom');

    await expect(rig.service.applyWebhookDecision(APPROVED)).rejects.toMatchObject({
      code: 'SOMETHING_ELSE',
    });
  });
});
