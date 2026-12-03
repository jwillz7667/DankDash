/**
 * Unit tests for CheckoutService.
 *
 * The service composes 13 repositories inside a single
 * `db.transaction(...)`. The rig fakes each one with an in-memory store
 * and replaces `db.transaction(fn)` with a passthrough `fn({})`, so the
 * 17 atomic steps run end-to-end without a Postgres connection.
 *
 * Timing: `vi.useFakeTimers()` pins `new Date()` to a Monday 14:00
 * America/Chicago (= 19:00 UTC) — squarely inside SAMPLE_HOURS so the
 * compliance hours rule passes deterministically regardless of when the
 * test suite is executed. Cart `expiresAt` is set to 4 hours after pinned
 * `now`, so the cart is unambiguously alive.
 *
 * Coverage map (every code path in checkout.service.ts):
 *   - happy path (full projection round-trip + inventory delta + cart
 *     deletion + ledger balance + payment intent stub shape)
 *   - 410 expired cart
 *   - 404 cross-user / missing cart
 *   - 404 cross-user / missing / soft-deleted address
 *   - 422 empty cart
 *   - 409 inventory shortage (with per-line `details` shape)
 *   - 422 compliance failure (over per-transaction edible THC limit)
 *   - 422 payment-method cross-user
 *   - payment-method resolution: supplied, default, no method available
 *   - short-code collision retry
 *   - RepositoryError: missing user, missing dispensary, dangling
 *     listing, dangling product, inventory decrement returned null
 */
import {
  type AeropayPayment,
  type AeropayPaymentStatus,
  type CreatePaymentInput,
} from '@dankdash/aeropay';
import {
  DomainError,
  ComplianceError,
  ExternalServiceError,
  InventoryError,
  InvariantError,
  NotFoundError,
  PaymentError,
  RepositoryError,
  ValidationError,
} from '@dankdash/types';
import { OrderError } from '@dankdash/orders';
import { Logger } from '@nestjs/common';
import { type EventEmitter2 } from '@nestjs/event-emitter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CartExpiredError,
  CheckoutService,
  CheckoutOrderNotPayableError,
  type CheckoutOrderTransitions,
  type CheckoutScopedRepos,
  type CheckoutScopedReposFactory,
  type PaymentSettlementPort,
} from './checkout.service.js';
import { OrderingUnavailableError } from '../cart/ordering-availability.js';
import { AddressValidationError } from '../geocoding/address-verification.js';
import { type OrderPlacedEvent } from '../orders/order-placed.events.js';
import type { OrderTransitionedEvent } from '../orders/order-transition.events.js';
import type {
  DeferredTransitionResult,
  TransitionRequest,
} from '../orders/order-transition.service.js';
import type { AeropayClientLike } from '../payments/tokens.js';
import type {
  Cart,
  CartItem,
  CartItemsRepository,
  CartsRepository,
  CheckoutIdempotencyMatch,
  Database,
  Dispensary,
  DispensariesRepository,
  DispensaryListing,
  DispensaryListingsRepository,
  LedgerEntriesRepository,
  LedgerEntry,
  NewLedgerEntry,
  NewOrder,
  NewOrderEvent,
  NewOrderItem,
  NewPaymentTransaction,
  NewPromoRedemption,
  Order,
  OrderInventoryRestorationsRepository,
  OrderStatus,
  OrderEvent,
  OrderEventsRepository,
  OrderItem,
  OrderItemsRepository,
  OrdersRepository,
  PaymentMethod,
  PaymentMethodsRepository,
  PaymentTransaction,
  PaymentTransactionsRepository,
  Product,
  ProductsRepository,
  PromoCode,
  PromoCodesRepository,
  PromoRedemption,
  PromoRedemptionsRepository,
  User,
  UserAddress,
  UserAddressesRepository,
  UsersRepository,
} from '@dankdash/db';

const USER_ID = '01935f3d-0000-7000-8000-000000000001';
const OTHER_USER_ID = '01935f3d-0000-7000-8000-0000000000ff';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-000000000010';
const CART_ID = '01935f3d-0000-7000-8000-000000000020';
const LISTING_ID = '01935f3d-0000-7000-8000-000000000030';
const ITEM_ID = '01935f3d-0000-7000-8000-000000000040';
const PRODUCT_ID = '01935f3d-0000-7000-8000-000000000050';
const ADDRESS_ID = '01935f3d-0000-7000-8000-000000000060';
const PAYMENT_METHOD_ID = '01935f3d-0000-7000-8000-000000000070';
const OTHER_PAYMENT_METHOD_ID = '01935f3d-0000-7000-8000-000000000071';

/** Pinned wall-clock for every test — Mon 2026-05-18 14:00 America/Chicago. */
const PINNED_NOW = new Date('2026-05-18T19:00:00.000Z');
const FUTURE_EXPIRY = new Date(PINNED_NOW.getTime() + 4 * 60 * 60 * 1000);
const PAST_EXPIRY = new Date(PINNED_NOW.getTime() - 60 * 1000);

/** 09:00 – 22:00 every day, comfortably bracketing 14:00 CT. */
const SAMPLE_HOURS = {
  mon: { open: '09:00', close: '22:00' },
  tue: { open: '09:00', close: '22:00' },
  wed: { open: '09:00', close: '22:00' },
  thu: { open: '09:00', close: '22:00' },
  fri: { open: '09:00', close: '22:00' },
  sat: { open: '10:00', close: '22:00' },
  sun: { open: '10:00', close: '22:00' },
};

/** Tight Minneapolis square containing the delivery address fixture. */
const SAMPLE_POLYGON = {
  type: 'Polygon' as const,
  coordinates: [
    [
      [-93.3, 44.9],
      [-93.2, 44.9],
      [-93.2, 45.0],
      [-93.3, 45.0],
      [-93.3, 44.9],
    ] as ReadonlyArray<readonly [number, number]>,
  ] as ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
};

function makeCart(overrides: Partial<Cart> = {}): Cart {
  const createdAt = new Date(PINNED_NOW.getTime() - 30 * 60 * 1000);
  return {
    id: CART_ID,
    userId: USER_ID,
    dispensaryId: DISPENSARY_ID,
    promoCodeId: null,
    expiresAt: FUTURE_EXPIRY,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function makeListing(overrides: Partial<DispensaryListing> = {}): DispensaryListing {
  const createdAt = new Date('2026-05-01T00:00:00.000Z');
  return {
    id: LISTING_ID,
    dispensaryId: DISPENSARY_ID,
    productId: PRODUCT_ID,
    sku: 'NS-PE-3.5G',
    priceCents: 4500,
    compareAtPriceCents: null,
    quantityAvailable: 25,
    imageKeys: [],
    metrcPackageTag: '1A4FF0100000022000000123',
    lastSyncedAt: null,
    isActive: true,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

function makeProduct(overrides: Partial<Product> = {}): Product {
  const createdAt = new Date('2026-05-01T00:00:00.000Z');
  return {
    id: PRODUCT_ID,
    categoryId: '01935f3d-0000-7000-8000-0000000000a1',
    brand: 'Sunny Side',
    name: 'Sour Tangie 3.5g',
    description: 'Sativa-dominant hybrid.',
    productType: 'flower',
    strainType: 'sativa',
    thcMgPerUnit: '24.500',
    cbdMgPerUnit: '0.100',
    weightGramsPerUnit: '3.500',
    servingCount: null,
    thcMgPerServing: null,
    imageKeys: [],
    searchVector: null,
    createdByDispensaryId: null,
    sourceProductId: null,
    effectsTags: [],
    flavorTags: [],
    isActive: true,
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
    ...overrides,
  };
}

function makeDispensary(overrides: Partial<Dispensary> = {}): Dispensary {
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: DISPENSARY_ID,
    legalName: 'North Star Cannabis Co.',
    dba: 'North Star',
    licenseNumber: 'OCM-12345',
    licenseType: 'retailer',
    licenseIssuedAt: '2024-01-01',
    licenseExpiresAt: '2028-01-01',
    metrcFacilityId: null,
    metrcApiKeyEnc: null,
    posProvider: 'manual',
    posCredentialsEnc: null,
    posLastSyncedAt: null,
    addressLine1: '100 Main St',
    addressLine2: null,
    city: 'Minneapolis',
    region: 'MN',
    postalCode: '55401',
    location: { type: 'Point', coordinates: [-93.27, 44.97] },
    deliveryPolygon: SAMPLE_POLYGON,
    hoursJson: SAMPLE_HOURS,
    phone: '+16125551234',
    email: 'orders@northstar.example',
    logoImageKey: null,
    heroImageKey: null,
    brandColorHex: null,
    aeropayAccountRef: null,
    isAcceptingOrders: true,
    ratingAvg: '4.87',
    ratingCount: 100,
    status: 'active',
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
    ...overrides,
  };
}

function makeUser(overrides: Partial<User> = {}): User {
  const createdAt = new Date('2025-01-01T00:00:00.000Z');
  return {
    id: USER_ID,
    email: 'buyer@example.com',
    phone: '+16125550001',
    passwordHash: 'argon2id$placeholder',
    role: 'customer',
    status: 'active',
    firstName: 'Test',
    lastName: 'Buyer',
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
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
    ...overrides,
  };
}

function makeUserAddress(overrides: Partial<UserAddress> = {}): UserAddress {
  const createdAt = new Date('2025-06-15T00:00:00.000Z');
  return {
    id: ADDRESS_ID,
    userId: USER_ID,
    label: 'Home',
    line1: '500 Nicollet Mall',
    line2: null,
    city: 'Minneapolis',
    region: 'MN',
    postalCode: '55402',
    country: 'US',
    location: { type: 'Point', coordinates: [-93.27, 44.97] },
    isDefault: true,
    isValidated: true,
    validatedAt: createdAt,
    deliveryInstructions: 'Buzz #3',
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
    ...overrides,
  };
}

function makePaymentMethod(overrides: Partial<PaymentMethod> = {}): PaymentMethod {
  const createdAt = new Date('2025-06-15T00:00:00.000Z');
  return {
    id: PAYMENT_METHOD_ID,
    userId: USER_ID,
    type: 'aeropay_ach',
    aeropayPaymentMethodRef: 'apm_abc123',
    bankName: 'Wells Fargo',
    last4: '0042',
    isDefault: true,
    status: 'active',
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
    ...overrides,
  };
}

function makeCartItem(overrides: Partial<CartItem> = {}): CartItem {
  const createdAt = new Date(PINNED_NOW.getTime() - 15 * 60 * 1000);
  return {
    id: ITEM_ID,
    cartId: CART_ID,
    listingId: LISTING_ID,
    quantity: 2,
    unitPriceCents: 4500,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

class FakeCartsRepo implements Pick<CartsRepository, 'findByIdForUserForUpdate' | 'deleteById'> {
  public rows = new Map<string, Cart>();
  public deleteCalls: string[] = [];

  seed(cart: Cart): void {
    this.rows.set(cart.id, cart);
  }

  findByIdForUserForUpdate(id: string, userId: string): Promise<Cart | null> {
    const row = this.rows.get(id);
    return Promise.resolve(row?.userId === userId ? row : null);
  }

  deleteById(id: string): Promise<void> {
    this.deleteCalls.push(id);
    this.rows.delete(id);
    return Promise.resolve();
  }
}

class FakeCartItemsRepo implements Pick<CartItemsRepository, 'listForCart'> {
  public rows = new Map<string, CartItem>();

  seed(item: CartItem): void {
    this.rows.set(item.id, item);
  }

  listForCart(cartId: string): Promise<readonly CartItem[]> {
    return Promise.resolve([...this.rows.values()].filter((r) => r.cartId === cartId));
  }
}

class FakePromoCodesRepo implements Pick<PromoCodesRepository, 'findByIdForUpdate'> {
  public rows = new Map<string, PromoCode>();

  seed(promo: PromoCode): void {
    this.rows.set(promo.id, promo);
  }

  findByIdForUpdate(id: string): Promise<PromoCode | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
}

class FakePromoRedemptionsRepo implements Pick<
  PromoRedemptionsRepository,
  'create' | 'countForPromo' | 'countForPromoAndUser' | 'deleteForOrder'
> {
  public created: NewPromoRedemption[] = [];
  public released: string[] = [];

  deleteForOrder(orderId: string): Promise<number> {
    this.released.push(orderId);
    const before = this.created.length;
    this.created = this.created.filter((r) => r.orderId !== orderId);
    return Promise.resolve(before - this.created.length);
  }

  public global = new Map<string, number>();
  public perUser = new Map<string, number>();

  create(
    input: Omit<NewPromoRedemption, 'id'> & { readonly id?: string },
  ): Promise<PromoRedemption> {
    const row: PromoRedemption = {
      id: input.id ?? 'redemption-1',
      promoId: input.promoId,
      userId: input.userId,
      orderId: input.orderId,
      amountAppliedCents: input.amountAppliedCents,
      createdAt: input.createdAt ?? new Date(PINNED_NOW),
    };
    this.created.push(row);
    return Promise.resolve(row);
  }

  countForPromo(promoId: string): Promise<number> {
    return Promise.resolve(this.global.get(promoId) ?? 0);
  }

  countForPromoAndUser(promoId: string, userId: string): Promise<number> {
    return Promise.resolve(this.perUser.get(`${promoId}:${userId}`) ?? 0);
  }
}

class FakeListingsRepo implements Pick<
  DispensaryListingsRepository,
  'findManyByIdsForUpdate' | 'decrementInventory'
> {
  public rows = new Map<string, DispensaryListing>();
  public decrementCalls: { id: string; qty: number }[] = [];
  /** Force the next decrementInventory call to return null (race-window
   *  simulation), then return to normal. */
  public decrementReturnsNullOnce = false;

  seed(row: DispensaryListing): void {
    this.rows.set(row.id, row);
  }

  findManyByIdsForUpdate(ids: readonly string[]): Promise<readonly DispensaryListing[]> {
    return Promise.resolve(
      ids.map((id) => this.rows.get(id)).filter((r): r is DispensaryListing => r !== undefined),
    );
  }

  decrementInventory(id: string, quantity: number): Promise<DispensaryListing | null> {
    this.decrementCalls.push({ id, qty: quantity });
    if (this.decrementReturnsNullOnce) {
      this.decrementReturnsNullOnce = false;
      return Promise.resolve(null);
    }
    const existing = this.rows.get(id);
    if (existing === undefined) return Promise.resolve(null);
    if (existing.quantityAvailable < quantity) return Promise.resolve(null);
    const next: DispensaryListing = {
      ...existing,
      quantityAvailable: existing.quantityAvailable - quantity,
    };
    this.rows.set(id, next);
    return Promise.resolve(next);
  }
}

class FakeDispensariesRepo implements Pick<
  DispensariesRepository,
  'findById' | 'deliveryPolygonContains'
> {
  public rows = new Map<string, Dispensary>();
  /** What the (PostGIS) geofence probe answers. */
  public insidePolygon = true;
  public containsCalls: { dispensaryId: string; point: UserAddress['location'] }[] = [];
  deliveryPolygonContains(dispensaryId: string, point: UserAddress['location']): Promise<boolean> {
    this.containsCalls.push({ dispensaryId, point });
    return Promise.resolve(this.insidePolygon);
  }
  seed(row: Dispensary): void {
    this.rows.set(row.id, row);
  }
  findById(id: string): Promise<Dispensary | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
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

class FakeUserAddressesRepo implements Pick<UserAddressesRepository, 'findById'> {
  public rows = new Map<string, UserAddress>();
  seed(row: UserAddress): void {
    this.rows.set(row.id, row);
  }
  findById(id: string): Promise<UserAddress | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
}

class FakeProductsRepo implements Pick<ProductsRepository, 'findManyByIds'> {
  public rows = new Map<string, Product>();
  seed(row: Product): void {
    this.rows.set(row.id, row);
  }
  findManyByIds(ids: readonly string[]): Promise<readonly Product[]> {
    return Promise.resolve(
      ids.map((id) => this.rows.get(id)).filter((r): r is Product => r !== undefined),
    );
  }
}

class FakeOrdersRepo implements Pick<
  OrdersRepository,
  | 'create'
  | 'createWithUniqueShortCode'
  | 'findById'
  | 'findByCheckoutIdempotencyKey'
  | 'recordCheckoutIdempotencyKey'
> {
  public rows = new Map<string, Order>();
  public shortCodeChecks: { code: string }[] = [];
  /** Set to a function to control which generated short codes are
   *  reported as already-existing. Default: nothing collides. */
  public shortCodeExistsImpl: (code: string) => boolean = () => false;
  /** `${userId}:${key}` → the order it created and the cart it consumed. */
  public idempotencyKeys = new Map<string, { orderId: string; cartId: string }>();
  /** Runs before each `findById` (lets a test move the order concurrently). */
  public onFindById: (id: string) => void = () => undefined;
  /** When set, `recordCheckoutIdempotencyKey` throws it (race simulation). */
  public recordKeyThrows: unknown = null;
  /** Runs when `recordKeyThrows` fires (lets a test bind the winner). */
  public onRecordKeyConflict: () => void = () => undefined;
  private idSeq = 1;

  async createWithUniqueShortCode(
    input: Omit<NewOrder, 'id' | 'shortCode'> & { readonly id?: string },
    generate: () => string,
    maxAttempts = 8,
  ): Promise<Order> {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const code = generate();
      this.shortCodeChecks.push({ code });
      if (this.shortCodeExistsImpl(code)) continue;
      return this.create({ ...input, shortCode: code });
    }
    throw new RepositoryError(`no unique short code after ${String(maxAttempts)} attempts`);
  }

  findById(id: string): Promise<Order | null> {
    this.onFindById(id);
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  findByCheckoutIdempotencyKey(
    userId: string,
    key: string,
  ): Promise<CheckoutIdempotencyMatch | null> {
    const bound = this.idempotencyKeys.get(`${userId}:${key}`);
    const order = bound === undefined ? undefined : this.rows.get(bound.orderId);
    return Promise.resolve(
      bound === undefined || order === undefined ? null : { order, cartId: bound.cartId },
    );
  }

  /** Moves an order to `status` (simulates another actor's transition). */
  setStatus(id: string, status: OrderStatus): void {
    const row = this.rows.get(id);
    if (row !== undefined) this.rows.set(id, { ...row, status });
  }

  recordCheckoutIdempotencyKey(
    userId: string,
    key: string,
    orderId: string,
    cartId: string,
  ): Promise<void> {
    if (this.recordKeyThrows !== null) {
      const err = this.recordKeyThrows;
      this.recordKeyThrows = null;
      this.onRecordKeyConflict();
      return Promise.reject(err instanceof Error ? err : new TypeError('non-error'));
    }
    this.idempotencyKeys.set(`${userId}:${key}`, { orderId, cartId });
    return Promise.resolve();
  }

  create(input: Omit<NewOrder, 'id'> & { readonly id?: string }): Promise<Order> {
    const id =
      input.id ?? `01935f3d-0000-7000-8000-${String(0x1000 + this.idSeq++).padStart(12, '0')}`;
    const created = new Date(PINNED_NOW);
    const row: Order = {
      id,
      shortCode: input.shortCode,
      userId: input.userId,
      dispensaryId: input.dispensaryId,
      driverId: input.driverId ?? null,
      deliveryAddressId: input.deliveryAddressId,
      status: input.status ?? 'placed',
      statusChangedAt: input.statusChangedAt ?? created,
      subtotalCents: input.subtotalCents,
      cannabisTaxCents: input.cannabisTaxCents,
      salesTaxCents: input.salesTaxCents,
      deliveryFeeCents: input.deliveryFeeCents,
      driverTipCents: input.driverTipCents ?? 0,
      discountCents: input.discountCents ?? 0,
      totalCents: input.totalCents,
      promoCodeId: input.promoCodeId ?? null,
      discountFundedBy: input.discountFundedBy ?? null,
      complianceCheckPayload: input.complianceCheckPayload,
      deliveryAddressSnapshot: input.deliveryAddressSnapshot,
      scheduledFor: input.scheduledFor ?? null,
      placedAt: input.placedAt ?? created,
      paymentFailedAt: input.paymentFailedAt ?? null,
      acceptedAt: input.acceptedAt ?? null,
      rejectedAt: input.rejectedAt ?? null,
      preppingAt: input.preppingAt ?? null,
      preparedAt: input.preparedAt ?? null,
      awaitingDriverAt: input.awaitingDriverAt ?? null,
      dispatchFailedAt: input.dispatchFailedAt ?? null,
      driverAssignedAt: input.driverAssignedAt ?? null,
      enRoutePickupAt: input.enRoutePickupAt ?? null,
      pickedUpAt: input.pickedUpAt ?? null,
      enRouteDropoffAt: input.enRouteDropoffAt ?? null,
      arrivedAtDropoffAt: input.arrivedAtDropoffAt ?? null,
      idScanPendingAt: input.idScanPendingAt ?? null,
      deliveredAt: input.deliveredAt ?? null,
      returnedToStoreAt: input.returnedToStoreAt ?? null,
      canceledAt: input.canceledAt ?? null,
      canceledBy: input.canceledBy ?? null,
      cancelReason: input.cancelReason ?? null,
      disputedAt: input.disputedAt ?? null,
      deliveryIdScanRef: input.deliveryIdScanRef ?? null,
      deliveryIdScanPassed: input.deliveryIdScanPassed ?? null,
      deliveryIdScanAt: input.deliveryIdScanAt ?? null,
      customerRating: input.customerRating ?? null,
      customerReview: input.customerReview ?? null,
      dispensaryRating: input.dispensaryRating ?? null,
      driverRating: input.driverRating ?? null,
      ratedAt: input.ratedAt ?? null,
      createdAt: input.createdAt ?? created,
      updatedAt: input.updatedAt ?? created,
    };
    this.rows.set(id, row);
    return Promise.resolve(row);
  }
}

class FakeOrderItemsRepo implements Pick<OrderItemsRepository, 'createMany' | 'listForOrder'> {
  public rows: OrderItem[] = [];
  private idSeq = 1;

  listForOrder(orderId: string): Promise<readonly OrderItem[]> {
    return Promise.resolve(this.rows.filter((r) => r.orderId === orderId));
  }

  createMany(
    inputs: readonly (Omit<NewOrderItem, 'id'> & { readonly id?: string })[],
  ): Promise<readonly OrderItem[]> {
    const created: OrderItem[] = inputs.map((input) => {
      const id =
        input.id ?? `01935f3d-0000-7000-8000-${String(0x2000 + this.idSeq++).padStart(12, '0')}`;
      const now = new Date(PINNED_NOW);
      return {
        id,
        orderId: input.orderId,
        listingId: input.listingId,
        productSnapshot: input.productSnapshot,
        metrcPackageTag: input.metrcPackageTag ?? null,
        quantity: input.quantity,
        unitPriceCents: input.unitPriceCents,
        lineSubtotalCents: input.lineSubtotalCents,
        thcMgTotal: input.thcMgTotal,
        cbdMgTotal: input.cbdMgTotal ?? '0',
        weightGramsTotal: input.weightGramsTotal ?? '0',
        cannabisTaxCents: input.cannabisTaxCents,
        salesTaxCents: input.salesTaxCents,
        createdAt: input.createdAt ?? now,
      };
    });
    this.rows.push(...created);
    return Promise.resolve(created);
  }
}

class FakeOrderEventsRepo implements Pick<OrderEventsRepository, 'record'> {
  public rows: OrderEvent[] = [];
  private idSeq = 1;

  record(input: Omit<NewOrderEvent, 'id'> & { readonly id?: string }): Promise<OrderEvent> {
    const id =
      input.id ?? `01935f3d-0000-7000-8000-${String(0x3000 + this.idSeq++).padStart(12, '0')}`;
    const row: OrderEvent = {
      id,
      orderId: input.orderId,
      eventType: input.eventType,
      actorUserId: input.actorUserId ?? null,
      actorRole: input.actorRole ?? null,
      payload: input.payload ?? {},
      occurredAt: input.occurredAt ?? new Date(PINNED_NOW),
    };
    this.rows.push(row);
    return Promise.resolve(row);
  }
}

class FakePaymentMethodsRepo implements Pick<
  PaymentMethodsRepository,
  'findById' | 'findDefaultForUser'
> {
  public rows = new Map<string, PaymentMethod>();
  seed(row: PaymentMethod): void {
    this.rows.set(row.id, row);
  }
  findById(id: string): Promise<PaymentMethod | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
  findDefaultForUser(userId: string): Promise<PaymentMethod | null> {
    return Promise.resolve(
      [...this.rows.values()].find(
        (r) => r.userId === userId && r.isDefault && r.deletedAt === null,
      ) ?? null,
    );
  }
}

class FakePaymentTransactionsRepo implements Pick<
  PaymentTransactionsRepository,
  'create' | 'completeInitiated' | 'findById' | 'listForOrder' | 'flagForReview'
> {
  public rows: PaymentTransaction[] = [];
  private idSeq = 1;

  flagForReview(id: string, reason: string, at: Date): Promise<PaymentTransaction | null> {
    const idx = this.rows.findIndex((r) => r.id === id);
    const existing = this.rows[idx];
    if (existing === undefined) return Promise.resolve(null);
    const next: PaymentTransaction = {
      ...existing,
      reviewRequiredAt: existing.reviewRequiredAt ?? at,
      reviewReason: reason,
    };
    this.rows[idx] = next;
    return Promise.resolve(next);
  }

  findById(id: string): Promise<PaymentTransaction | null> {
    return Promise.resolve(this.rows.find((r) => r.id === id) ?? null);
  }

  listForOrder(orderId: string): Promise<readonly PaymentTransaction[]> {
    return Promise.resolve(this.rows.filter((r) => r.orderId === orderId));
  }

  completeInitiated(
    id: string,
    patch: Partial<NewPaymentTransaction> & Pick<NewPaymentTransaction, 'status'>,
  ): Promise<PaymentTransaction | null> {
    const idx = this.rows.findIndex((r) => r.id === id && r.status === 'initiated');
    const existing = this.rows[idx];
    if (existing === undefined) return Promise.resolve(null);
    const next: PaymentTransaction = {
      ...existing,
      status: patch.status,
      providerRef: patch.providerRef ?? existing.providerRef,
      authorizedAt: patch.authorizedAt ?? existing.authorizedAt,
      failedAt: patch.failedAt ?? existing.failedAt,
      failureCode: patch.failureCode ?? existing.failureCode,
      failureReason: patch.failureReason ?? existing.failureReason,
      rawResponse: patch.rawResponse ?? existing.rawResponse,
    };
    this.rows[idx] = next;
    return Promise.resolve(next);
  }

  create(
    input: Omit<NewPaymentTransaction, 'id'> & { readonly id?: string },
  ): Promise<PaymentTransaction> {
    const id =
      input.id ?? `01935f3d-0000-7000-8000-${String(0x4000 + this.idSeq++).padStart(12, '0')}`;
    const now = new Date(PINNED_NOW);
    const row: PaymentTransaction = {
      id,
      orderId: input.orderId,
      paymentMethodId: input.paymentMethodId ?? null,
      provider: input.provider,
      providerRef: input.providerRef,
      amountCents: input.amountCents,
      status: input.status,
      failureCode: input.failureCode ?? null,
      failureReason: input.failureReason ?? null,
      initiatedAt: input.initiatedAt ?? now,
      authorizedAt: input.authorizedAt ?? null,
      settledAt: input.settledAt ?? null,
      failedAt: input.failedAt ?? null,
      canceledAt: input.canceledAt ?? null,
      rawResponse: input.rawResponse ?? null,
      reviewRequiredAt: null,
      reviewReason: null,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    };
    this.rows.push(row);
    return Promise.resolve(row);
  }
}

class FakeLedgerEntriesRepo implements Pick<LedgerEntriesRepository, 'recordTransaction'> {
  public rows: LedgerEntry[] = [];
  private idSeq = 1;

  recordTransaction(
    entries: readonly (Omit<NewLedgerEntry, 'id'> & { readonly id?: string })[],
  ): Promise<readonly LedgerEntry[]> {
    if (entries.length === 0) {
      throw new InvariantError('recordTransaction: at least one entry required');
    }
    let debit = 0;
    let credit = 0;
    for (const e of entries) {
      debit += e.debitCents ?? 0;
      credit += e.creditCents ?? 0;
    }
    if (debit !== credit) {
      throw new InvariantError(
        `recordTransaction: unbalanced ledger — debits=${String(debit)} credits=${String(credit)}`,
      );
    }
    const now = new Date(PINNED_NOW);
    const materialized: LedgerEntry[] = entries.map((e) => ({
      id: e.id ?? `01935f3d-0000-7000-8000-${String(0x5000 + this.idSeq++).padStart(12, '0')}`,
      orderId: e.orderId ?? null,
      payoutId: e.payoutId ?? null,
      refundId: e.refundId ?? null,
      accountType: e.accountType,
      accountRef: e.accountRef ?? null,
      debitCents: e.debitCents ?? 0,
      creditCents: e.creditCents ?? 0,
      description: e.description,
      occurredAt: e.occurredAt ?? now,
      createdAt: e.createdAt ?? now,
    }));
    this.rows.push(...materialized);
    return Promise.resolve(materialized);
  }
}

/**
 * Coerce an arbitrary thrown value into an Error so we can pass it
 * through `Promise.reject(...)` without tripping the eslint
 * `prefer-promise-reject-errors` / `no-base-to-string` rules. Tests use
 * this to simulate the SDK throwing a non-Error value (e.g. a plain
 * string from a fetch shim) while keeping the rejected reason a real
 * Error subclass for the checkout service's `instanceof DomainError`
 * branch.
 */
function coerceToError(value: unknown): Error {
  if (value instanceof Error) return value;
  if (typeof value === 'string') return new Error(value);
  try {
    return new Error(JSON.stringify(value));
  } catch {
    return new Error('non-serializable rejection value');
  }
}

class FakeAeropayClient implements AeropayClientLike {
  public createCalls: CreatePaymentInput[] = [];
  /** Transaction depth observed at each createPayment call. */
  public txDepthAtCall: number[] = [];
  /** How many consecutive calls `nextThrow` applies to. */
  public throwTimes = 1;
  /** Reads the rig's current transaction depth. */
  public txDepth: () => number = () => 0;
  /** Synchronous result that the next `createPayment` returns. Tests
   *  override this when they need to simulate an authorize/settle/fail. */
  public nextStatus: AeropayPaymentStatus = 'initiated';
  /** Set to throw on the next `createPayment` (network / 5xx simulation). */
  public nextThrow: unknown = null;
  private idSeq = 1;

  /** Aeropay coalesces calls that share an idempotency key. */
  private readonly byKey = new Map<string, string>();

  createPayment = (input: CreatePaymentInput): Promise<AeropayPayment> => {
    this.createCalls.push(input);
    this.txDepthAtCall.push(this.txDepth());
    if (this.nextThrow !== null) {
      const err = this.nextThrow;
      this.throwTimes -= 1;
      if (this.throwTimes <= 0) {
        this.nextThrow = null;
        this.throwTimes = 1;
      }
      return Promise.reject(coerceToError(err));
    }
    const existingId = this.byKey.get(input.idempotencyKey);
    const id = existingId ?? `pay_test_${String(this.idSeq++).padStart(6, '0')}`;
    this.byKey.set(input.idempotencyKey, id);
    return Promise.resolve({
      id,
      status: this.nextStatus,
      amountCents: input.amountCents,
      bankAccountId: input.bankAccountId,
      customerRef: input.customerRef,
      orderRef: input.orderRef,
      createdAt: new Date(PINNED_NOW),
    });
  };

  linkBankAccount = (): Promise<never> => Promise.reject(new Error('not used in checkout'));
  getBankAccount = (): Promise<never> => Promise.reject(new Error('not used in checkout'));
  getPayment = (): Promise<never> => Promise.reject(new Error('not used in checkout'));
  cancelPayment = (): Promise<never> => Promise.reject(new Error('not used in checkout'));
  refundPayment = (): Promise<never> => Promise.reject(new Error('not used in checkout'));
  createPayout = (): Promise<never> => Promise.reject(new Error('not used in checkout'));
}

/** Records one-shot stock restores and applies them to the fake listings. */
class FakeInventoryRestorations implements Pick<
  OrderInventoryRestorationsRepository,
  'restoreForOrder'
> {
  public calls: { orderId: string; toStatus: OrderStatus }[] = [];
  private readonly restored = new Set<string>();

  constructor(
    private readonly orderItems: FakeOrderItemsRepo,
    private readonly listings: FakeListingsRepo,
  ) {}

  restoreForOrder(orderId: string, toStatus: OrderStatus): Promise<boolean> {
    this.calls.push({ orderId, toStatus });
    if (this.restored.has(orderId)) return Promise.resolve(false);
    this.restored.add(orderId);
    for (const item of this.orderItems.rows.filter((r) => r.orderId === orderId)) {
      const listing = this.listings.rows.get(item.listingId);
      if (listing !== undefined) {
        this.listings.rows.set(listing.id, {
          ...listing,
          quantityAvailable: listing.quantityAvailable + item.quantity,
        });
      }
    }
    return Promise.resolve(true);
  }
}

/** Records PAYMENT_FAILED transitions and applies them to the fake orders. */
class FakeOrderTransitions implements CheckoutOrderTransitions {
  public calls: TransitionRequest[] = [];
  public emitted: OrderTransitionedEvent[] = [];
  /** When set, the next transition throws it. */
  public nextThrow: unknown = null;
  /**
   * The status a concurrent writer moved the order to, which is why the
   * thrown transition was refused. Applied when `nextThrow` fires.
   */
  public movedTo: OrderStatus = 'canceled';

  constructor(private readonly orders: FakeOrdersRepo) {}

  transitionWithinTx = (req: TransitionRequest): Promise<DeferredTransitionResult> => {
    this.calls.push(req);
    if (this.nextThrow !== null) {
      const err = this.nextThrow;
      this.nextThrow = null;
      if (err instanceof OrderError) this.orders.setStatus(req.orderId, this.movedTo);
      return Promise.reject(err instanceof Error ? err : new TypeError('non-error'));
    }
    const order = this.orders.rows.get(req.orderId);
    if (order === undefined) return Promise.reject(new RepositoryError('order missing'));
    this.orders.rows.set(order.id, { ...order, status: 'payment_failed' });
    const deferredEvent = {
      orderId: order.id,
      event: req.event,
    } as unknown as OrderTransitionedEvent;
    return Promise.resolve({
      result: {
        orderId: order.id,
        fromStatus: 'placed',
        toStatus: 'payment_failed',
        occurredAt: new Date(),
      },
      deferredEvent,
    });
  };

  emitDeferred = (event: OrderTransitionedEvent): void => {
    this.emitted.push(event);
  };
}

class FakeSettlement implements PaymentSettlementPort {
  public calls: { aeropayPaymentId: string; occurredAt: Date }[] = [];
  public reversals: { aeropayPaymentId: string; orderId: string }[] = [];
  public reversalThrows: unknown = null;

  reverseOutcomeUnknownCharge = (aeropayPaymentId: string, orderId: string): Promise<void> => {
    this.reversals.push({ aeropayPaymentId, orderId });
    if (this.reversalThrows !== null) {
      const err = this.reversalThrows;
      this.reversalThrows = null;
      return Promise.reject(err instanceof Error ? err : new TypeError('non-error'));
    }
    return Promise.resolve();
  };

  public nextThrow: unknown = null;
  constructor(private readonly payments: FakePaymentTransactionsRepo) {}

  settleAeropayPayment = (aeropayPaymentId: string, occurredAt: Date): Promise<void> => {
    this.calls.push({ aeropayPaymentId, occurredAt });
    if (this.nextThrow !== null) {
      const err = this.nextThrow;
      this.nextThrow = null;
      return Promise.reject(err instanceof Error ? err : new TypeError('non-error'));
    }
    const idx = this.payments.rows.findIndex((r) => r.providerRef === aeropayPaymentId);
    const row = this.payments.rows[idx];
    if (row !== undefined)
      this.payments.rows[idx] = { ...row, status: 'settled', settledAt: occurredAt };
    return Promise.resolve();
  };
}

interface Rig {
  readonly service: CheckoutService;
  readonly eventEmitter: EventEmitter2;
  readonly transitions: FakeOrderTransitions;
  readonly settlement: FakeSettlement;
  readonly carts: FakeCartsRepo;
  readonly items: FakeCartItemsRepo;
  readonly listings: FakeListingsRepo;
  readonly dispensaries: FakeDispensariesRepo;
  readonly users: FakeUsersRepo;
  readonly userAddresses: FakeUserAddressesRepo;
  readonly products: FakeProductsRepo;
  readonly orders: FakeOrdersRepo;
  readonly orderItems: FakeOrderItemsRepo;
  readonly orderEvents: FakeOrderEventsRepo;
  readonly paymentMethods: FakePaymentMethodsRepo;
  readonly paymentTransactions: FakePaymentTransactionsRepo;
  readonly ledgerEntries: FakeLedgerEntriesRepo;
  readonly promoCodes: FakePromoCodesRepo;
  readonly promoRedemptions: FakePromoRedemptionsRepo;
  readonly aeropay: FakeAeropayClient;
  readonly inventoryRestorations: FakeInventoryRestorations;
}

function makeRig(options: { readonly paymentsBypassEnabled?: boolean } = {}): Rig {
  const carts = new FakeCartsRepo();
  const items = new FakeCartItemsRepo();
  const listings = new FakeListingsRepo();
  const dispensaries = new FakeDispensariesRepo();
  const users = new FakeUsersRepo();
  const userAddresses = new FakeUserAddressesRepo();
  const products = new FakeProductsRepo();
  const orders = new FakeOrdersRepo();
  const orderItems = new FakeOrderItemsRepo();
  const orderEvents = new FakeOrderEventsRepo();
  const paymentMethods = new FakePaymentMethodsRepo();
  const paymentTransactions = new FakePaymentTransactionsRepo();
  const ledgerEntries = new FakeLedgerEntriesRepo();
  const promoCodes = new FakePromoCodesRepo();
  const promoRedemptions = new FakePromoRedemptionsRepo();
  const aeropay = new FakeAeropayClient();
  const inventoryRestorations = new FakeInventoryRestorations(orderItems, listings);
  let txDepth = 0;
  const fakeDb = {
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      txDepth += 1;
      try {
        return await fn({});
      } finally {
        txDepth -= 1;
      }
    },
  } as unknown as Database;
  aeropay.txDepth = () => txDepth;
  const factory: CheckoutScopedReposFactory = () =>
    ({
      carts,
      items,
      listings,
      dispensaries,
      users,
      userAddresses,
      products,
      orders,
      orderItems,
      orderEvents,
      paymentMethods,
      paymentTransactions,
      ledgerEntries,
      promoCodes,
      promoRedemptions,
      inventoryRestorations,
    }) as unknown as CheckoutScopedRepos;
  const eventEmitter = { emit: vi.fn() } as unknown as EventEmitter2;
  const transitions = new FakeOrderTransitions(orders);
  const settlement = new FakeSettlement(paymentTransactions);
  return {
    service: new CheckoutService(
      fakeDb,
      factory,
      aeropay,
      options.paymentsBypassEnabled ?? false,
      eventEmitter,
      transitions,
      settlement,
    ),
    eventEmitter,
    transitions,
    settlement,
    carts,
    items,
    listings,
    dispensaries,
    users,
    userAddresses,
    products,
    orders,
    orderItems,
    orderEvents,
    paymentMethods,
    paymentTransactions,
    ledgerEntries,
    promoCodes,
    promoRedemptions,
    aeropay,
    inventoryRestorations,
  };
}

/** Seeds the rig with the default happy-path graph (one cart, one
 *  2-unit flower line, plus the user's default linked bank account so
 *  the new Aeropay charge step has a funding source). Individual tests
 *  can re-seed selectively. */
function seedHappyPath(rig: Rig): void {
  rig.carts.seed(makeCart());
  rig.dispensaries.seed(makeDispensary());
  rig.users.seed(makeUser());
  rig.userAddresses.seed(makeUserAddress());
  rig.listings.seed(makeListing({ quantityAvailable: 10 }));
  rig.products.seed(makeProduct());
  rig.items.seed(makeCartItem({ quantity: 2 }));
  rig.paymentMethods.seed(makePaymentMethod());
}

describe('CheckoutService.checkout — happy path', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates an order with totals that reconcile via the orders_total_matches invariant', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 500,
    });

    // Pricing: 2 × $45.00 = $90.00 subtotal. Flower so 10% cannabis tax + 6.875% sales = $15.19.
    expect(res.order.subtotalCents).toBe(9000);
    expect(res.order.cannabisTaxCents).toBeGreaterThan(0);
    expect(res.order.salesTaxCents).toBeGreaterThan(0);
    expect(res.order.driverTipCents).toBe(500);
    expect(res.order.discountCents).toBe(0);
    expect(res.order.deliveryFeeCents).toBe(0);

    // The CHECK constraint mirror — server total must equal sum of components.
    const expectedTotal =
      res.order.subtotalCents +
      res.order.cannabisTaxCents +
      res.order.salesTaxCents +
      res.order.deliveryFeeCents +
      res.order.driverTipCents -
      res.order.discountCents;
    expect(res.order.totalCents).toBe(expectedTotal);
  });

  it('returns a 6-char short code generated by the @dankdash/utils generator', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.order.shortCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
  });

  it('returns the order id as a UUID, status placed, and timestamps as ISO strings', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.order.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.order.status).toBe('placed');
    expect(res.order.placedAt).toMatch(/T\d\d:\d\d:\d\d/);
    expect(res.order.statusChangedAt).toMatch(/T\d\d:\d\d:\d\d/);
  });

  it('emits ORDER_PLACED_EVENT post-commit so the realtime new-order fanout fires', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.eventEmitter.emit).toHaveBeenCalledOnce();
    const [eventName, payload] = (rig.eventEmitter.emit as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, OrderPlacedEvent];
    expect(eventName).toBe('order.placed');
    expect(payload.orderId).toBe(res.order.id);
    expect(payload.customerId).toBe(USER_ID);
    expect(payload.shortCode).toBe(res.order.shortCode);
    expect(payload.totalCents).toBe(res.order.totalCents);
    expect(payload.status).toBe('placed');
    expect(payload.placedAt).toBeInstanceOf(Date);
  });

  it('does not emit ORDER_PLACED_EVENT when checkout rolls back', async () => {
    rig.items.rows.clear(); // empty cart → 422, tx never commits
    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toThrow();
    expect(rig.eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('projects one order item per cart line with decimal-string THC/CBD/weight totals', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.order.items).toHaveLength(1);
    const [line] = res.order.items;
    expect(line).toBeDefined();
    expect(line?.quantity).toBe(2);
    expect(line?.unitPriceCents).toBe(4500);
    expect(line?.lineSubtotalCents).toBe(9000);
    // 2 × 3.500g = 7.000g flower; the totals come back as strings (NUMERIC).
    expect(line?.weightGramsTotal).toBe('7');
    // 2 × 24.500mg = 49.000mg THC.
    expect(line?.thcMgTotal).toBe('49');
    // 2 × 0.100mg CBD = 0.200mg.
    expect(line?.cbdMgTotal).toBe('0.2');
  });

  it('returns an Aeropay payment intent referencing the real upstream payment id', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.paymentIntent.provider).toBe('aeropay');
    expect(res.paymentIntent.status).toBe('initiated');
    expect(res.paymentIntent.providerRef).toMatch(/^pay_test_\d{6}$/);
    expect(res.paymentIntent.providerRef).toBe(rig.paymentTransactions.rows[0]?.providerRef);
    expect(res.paymentIntent.amountCents).toBe(res.order.totalCents);
    expect(res.paymentIntent.clientSecret).toBeNull();
  });

  it('returns a passing compliance evaluation with the rule set the engine emits', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.complianceCheck.passed).toBe(true);
    expect(res.complianceCheck.rules.every((r) => r.passed)).toBe(true);
    expect(res.complianceCheck.cartTotals.flowerGrams).toBeCloseTo(7, 3);
    expect(res.complianceCheck.limits.flowerGramsMax).toBeGreaterThan(0);
    expect(res.complianceCheck.evaluatedAt).toMatch(/T\d\d:\d\d:\d\d/);
    expect(res.complianceCheck.evaluationVersion.length).toBeGreaterThan(0);
  });

  it('decrements listing inventory by the order quantity', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.listings.decrementCalls).toEqual([{ id: LISTING_ID, qty: 2 }]);
    expect(rig.listings.rows.get(LISTING_ID)?.quantityAvailable).toBe(8);
  });

  it('deletes the cart (cart_items cascade in real DB)', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.carts.deleteCalls).toEqual([CART_ID]);
    expect(rig.carts.rows.has(CART_ID)).toBe(false);
  });

  it('appends an order_placed event with subtotal/total/itemCount payload', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.orderEvents.rows).toHaveLength(1);
    const [evt] = rig.orderEvents.rows;
    expect(evt?.eventType).toBe('order_placed');
    expect(evt?.actorRole).toBe('customer');
    expect(evt?.actorUserId).toBe(USER_ID);
    const payload = evt?.payload as {
      subtotalCents: number;
      totalCents: number;
      itemCount: number;
    };
    expect(payload.subtotalCents).toBe(9000);
    expect(payload.totalCents).toBeGreaterThan(9000);
    expect(payload.itemCount).toBe(1);
  });

  it('records a balanced double-entry ledger transaction (customer DR / aeropay_clearing CR)', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.ledgerEntries.rows).toHaveLength(2);
    const total = rig.ledgerEntries.rows.reduce((s, e) => s + e.debitCents, 0);
    const credits = rig.ledgerEntries.rows.reduce((s, e) => s + e.creditCents, 0);
    expect(total).toBe(credits);
    expect(total).toBe(res.order.totalCents);
    const customerSide = rig.ledgerEntries.rows.find((e) => e.accountType === 'customer');
    const clearingSide = rig.ledgerEntries.rows.find((e) => e.accountType === 'aeropay_clearing');
    expect(customerSide?.debitCents).toBe(res.order.totalCents);
    expect(customerSide?.creditCents).toBe(0);
    expect(clearingSide?.creditCents).toBe(res.order.totalCents);
    expect(clearingSide?.debitCents).toBe(0);
    expect(customerSide?.accountRef).toBe(USER_ID);
    expect(clearingSide?.accountRef).toBeNull();
  });

  it('snapshots the delivery address with the per-order instructions overriding the saved default', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
      deliveryInstructions: 'Leave at door',
    });

    const stored = rig.orders.rows.values().next().value;
    expect(stored).toBeDefined();
    const snapshot = stored?.deliveryAddressSnapshot as Record<string, unknown>;
    expect(snapshot.id).toBe(ADDRESS_ID);
    expect(snapshot.line1).toBe('500 Nicollet Mall');
    expect(snapshot.deliveryInstructions).toBe('Leave at door');
  });

  it('falls back to the saved deliveryInstructions when none supplied in the body', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    const stored = rig.orders.rows.values().next().value;
    const snapshot = stored?.deliveryAddressSnapshot as Record<string, unknown>;
    expect(snapshot.deliveryInstructions).toBe('Buzz #3');
  });

  it('snapshots the full compliance evaluation onto orders.compliance_check_payload', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    const stored = rig.orders.rows.values().next().value;
    const compliance = stored?.complianceCheckPayload as { passed: boolean; rules: unknown[] };
    expect(compliance.passed).toBe(true);
    expect(compliance.rules.length).toBeGreaterThan(0);
  });
});

describe('CheckoutService.checkout — scheduled orders', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // 3h ahead of PINNED_NOW (Mon 14:00 CT) → 17:00 CT, inside SAMPLE_HOURS
  // and within the [1h, 7d] scheduling window.
  const VALID_SLOT = new Date(PINNED_NOW.getTime() + 3 * 60 * 60 * 1000).toISOString();

  it('persists scheduledFor on the created order and echoes it on the response', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
      scheduledFor: VALID_SLOT,
    });

    const stored = rig.orders.rows.values().next().value;
    expect(stored?.scheduledFor).toEqual(new Date(VALID_SLOT));
    expect(res.order.scheduledFor).toBe(VALID_SLOT);
  });

  it('leaves scheduledFor null for an ASAP checkout (no scheduledFor supplied)', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    const stored = rig.orders.rows.values().next().value;
    expect(stored?.scheduledFor).toBeNull();
    expect(res.order.scheduledFor).toBeNull();
  });

  it('rejects 422 ValidationError for a slot beyond the 7-day horizon before creating an order', async () => {
    const tooFar = new Date(PINNED_NOW.getTime() + 8 * 24 * 60 * 60 * 1000).toISOString();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, {
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: 0,
        scheduledFor: tooFar,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // Gate runs before any persistence — no order, no inventory delta.
    expect(rig.orders.rows.size).toBe(0);
    expect(rig.listings.decrementCalls).toHaveLength(0);
  });

  describe('dispatch release inside sale hours (audit H-4)', () => {
    // A store that declares 06:00 opening is capped to the statutory 08:00
    // (MN_SALES_HOURS). Tue 2026-05-19 is CDT (UTC-5): 08:00 CT = 13:00Z.
    const EARLY_HOURS = {
      ...SAMPLE_HOURS,
      tue: { open: '06:00', close: '23:00' },
    };
    const SLOT_AT_OPEN = '2026-05-19T13:00:00.000Z'; // Tue 08:00 CT
    const SLOT_AFTER_LEAD = '2026-05-19T13:20:00.000Z'; // Tue 08:20 CT

    beforeEach(() => {
      rig.dispensaries.seed(makeDispensary({ hoursJson: EARLY_HOURS }));
    });

    it('rejects an 08:00 slot whose dispatch release (07:40) falls in the 02:00-08:00 ban', async () => {
      const err = await rig.service
        .checkout(USER_ID, CART_ID, {
          deliveryAddressId: ADDRESS_ID,
          driverTipCents: 0,
          scheduledFor: SLOT_AT_OPEN,
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).statusCode).toBe(422);
      expect((err as ValidationError).details).toMatchObject({
        code: 'SCHEDULED_BEFORE_DISPATCH_WINDOW',
        scheduledFor: SLOT_AT_OPEN,
        earliestScheduledFor: SLOT_AFTER_LEAD,
      });
      expect(rig.orders.rows.size).toBe(0);
      expect(rig.listings.decrementCalls).toHaveLength(0);
    });

    it('accepts the first slot whose dispatch release is at the 08:00 opening', async () => {
      const res = await rig.service.checkout(USER_ID, CART_ID, {
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: 0,
        scheduledFor: SLOT_AFTER_LEAD,
      });

      expect(res.order.scheduledFor).toBe(SLOT_AFTER_LEAD);
      expect(rig.orders.rows.size).toBe(1);
    });
  });
});

describe('CheckoutService.checkout — cart guards', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns 404 for a cart that belongs to a different user', async () => {
    rig.carts.rows.clear();
    rig.carts.seed(makeCart({ userId: OTHER_USER_ID }));

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns 404 for a cart id that does not exist', async () => {
    rig.carts.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns 410 (CartExpiredError) when the cart has expired', async () => {
    rig.carts.rows.clear();
    rig.carts.seed(makeCart({ expiresAt: PAST_EXPIRY }));

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(CartExpiredError);
    await expect(promise).rejects.toBeInstanceOf(DomainError);
    await expect(promise).rejects.toMatchObject({
      code: 'CART_EXPIRED',
      statusCode: 410,
      details: { cartId: CART_ID },
    });
  });

  it('returns 422 (ValidationError) when the cart is empty', async () => {
    rig.items.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('CheckoutService.checkout — address guards', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns 404 for an address that belongs to another user', async () => {
    rig.userAddresses.rows.clear();
    rig.userAddresses.seed(makeUserAddress({ userId: OTHER_USER_ID }));

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns 404 for a soft-deleted address', async () => {
    rig.userAddresses.rows.clear();
    rig.userAddresses.seed(makeUserAddress({ deletedAt: new Date(PINNED_NOW.getTime() - 60_000) }));

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns 404 when the address id does not exist', async () => {
    rig.userAddresses.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('CheckoutService.checkout — inventory + compliance', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects 409 InventoryError when a line exceeds available stock', async () => {
    rig.listings.rows.clear();
    rig.listings.seed(makeListing({ quantityAvailable: 1 }));

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(InventoryError);
    await expect(promise).rejects.toMatchObject({
      details: {
        shortages: [{ listingId: LISTING_ID, requested: 2, available: 1 }],
      },
    });
  });

  it('rejects 422 ComplianceError when an edible cart exceeds the 800mg per-transaction limit', async () => {
    // Re-seed with an edible product whose THC content forces failure.
    rig.products.rows.clear();
    rig.listings.rows.clear();
    rig.items.rows.clear();
    rig.products.seed(
      makeProduct({
        productType: 'edible',
        // 100mg per serving × 5 servings = 500mg per unit. Two units = 1000mg → > 800mg cap.
        thcMgPerUnit: '500.000',
        thcMgPerServing: '100.000',
        servingCount: 5,
        weightGramsPerUnit: '20.000',
      }),
    );
    rig.listings.seed(makeListing({ quantityAvailable: 10 }));
    rig.items.seed(makeCartItem({ quantity: 2 }));

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(ComplianceError);
    await expect(promise).rejects.toMatchObject({
      code: 'COMPLIANCE_EVALUATION_FAILED',
      details: { evaluation: { passed: false } },
    });
  });

  it('rolls back: no order, no event, no inventory delta, no ledger entries when compliance fails', async () => {
    rig.users.rows.clear();
    rig.users.seed(makeUser({ kycVerifiedAt: null })); // KYC will fail.

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(ComplianceError);

    // Service throws before order insert / inventory decrement / ledger writes.
    expect(rig.orders.rows.size).toBe(0);
    expect(rig.orderEvents.rows).toHaveLength(0);
    expect(rig.listings.decrementCalls).toHaveLength(0);
    expect(rig.ledgerEntries.rows).toHaveLength(0);
    expect(rig.carts.deleteCalls).toHaveLength(0);
  });
});

describe('CheckoutService.checkout — payment method resolution', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses the supplied paymentMethodId when it belongs to the user', async () => {
    // seedHappyPath already seeded the default method.
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
      paymentMethodId: PAYMENT_METHOD_ID,
    });

    expect(rig.paymentTransactions.rows[0]?.paymentMethodId).toBe(PAYMENT_METHOD_ID);
  });

  it('falls back to the user default when no paymentMethodId is supplied', async () => {
    // seedHappyPath already seeded the default method.
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.paymentTransactions.rows[0]?.paymentMethodId).toBe(PAYMENT_METHOD_ID);
  });

  it('rejects 402 PaymentError when no method supplied and the user has none on file', async () => {
    rig.paymentMethods.rows.clear();

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(PaymentError);
    await expect(promise).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_INVALID',
      statusCode: 402,
      details: { userId: USER_ID },
    });
    // No Aeropay call should have been made — we bailed before that.
    expect(rig.aeropay.createCalls).toHaveLength(0);
    expect(rig.paymentTransactions.rows).toHaveLength(0);
  });

  it('rejects 402 PaymentError when the default method is pending (link still in flight)', async () => {
    rig.paymentMethods.rows.clear();
    rig.paymentMethods.seed(
      makePaymentMethod({ status: 'pending', aeropayPaymentMethodRef: null }),
    );

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(PaymentError);
    await expect(promise).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_INVALID',
      statusCode: 402,
      details: { paymentMethodId: PAYMENT_METHOD_ID, status: 'pending' },
    });
  });

  it('rejects 402 PaymentError when the default method status is failed', async () => {
    rig.paymentMethods.rows.clear();
    rig.paymentMethods.seed(makePaymentMethod({ status: 'failed' }));

    await expect(
      rig.service.checkout(USER_ID, CART_ID, {
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: 0,
      }),
    ).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_INVALID',
      statusCode: 402,
    });
  });

  it('rejects 402 PaymentError when the active method has no aeropayPaymentMethodRef', async () => {
    rig.paymentMethods.rows.clear();
    rig.paymentMethods.seed(makePaymentMethod({ aeropayPaymentMethodRef: null }));

    await expect(
      rig.service.checkout(USER_ID, CART_ID, {
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: 0,
      }),
    ).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_INVALID',
      statusCode: 402,
    });
  });

  it('rejects 422 ValidationError when the supplied paymentMethodId belongs to another user', async () => {
    rig.paymentMethods.seed(
      makePaymentMethod({ id: OTHER_PAYMENT_METHOD_ID, userId: OTHER_USER_ID }),
    );

    await expect(
      rig.service.checkout(USER_ID, CART_ID, {
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: 0,
        paymentMethodId: OTHER_PAYMENT_METHOD_ID,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects 422 ValidationError when the supplied paymentMethodId is soft-deleted', async () => {
    rig.paymentMethods.rows.clear();
    rig.paymentMethods.seed(
      makePaymentMethod({ deletedAt: new Date(PINNED_NOW.getTime() - 60_000) }),
    );

    await expect(
      rig.service.checkout(USER_ID, CART_ID, {
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: 0,
        paymentMethodId: PAYMENT_METHOD_ID,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects 422 ValidationError when the supplied paymentMethodId does not exist', async () => {
    rig.paymentMethods.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, {
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: 0,
        paymentMethodId: PAYMENT_METHOD_ID,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('CheckoutService.checkout — Aeropay charge', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('charges with an idempotency key derived from the order id (stable across retries)', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.aeropay.createCalls).toHaveLength(1);
    const [call] = rig.aeropay.createCalls;
    expect(call?.idempotencyKey).toBe(`checkout:${res.order.id}`);
  });

  it('runs the charge outside any database transaction (no row locks across HTTP)', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.aeropay.txDepthAtCall).toEqual([0]);
  });

  it('commits the order with an initiated payment before charging, then records the charge', async () => {
    let rowAtChargeTime: { status: string; providerRef: string } | undefined;
    const original = rig.aeropay.createPayment;
    rig.aeropay.createPayment = (input) => {
      const row = rig.paymentTransactions.rows[0];
      rowAtChargeTime =
        row === undefined ? undefined : { status: row.status, providerRef: row.providerRef };
      return original(input);
    };

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rowAtChargeTime?.status).toBe('initiated');
    expect(rowAtChargeTime?.providerRef).toBe(`pending:${res.paymentIntent.id}`);
    expect(res.paymentIntent.providerRef).toMatch(/^pay_test_\d{6}$/);
    expect(rig.ledgerEntries.rows).toHaveLength(2);
  });

  it('passes the linked bank-account ref + amount + customer/order refs to Aeropay', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 250,
    });

    expect(rig.aeropay.createCalls).toHaveLength(1);
    const [call] = rig.aeropay.createCalls;
    expect(call?.bankAccountId).toBe('apm_abc123');
    expect(call?.amountCents).toBe(res.order.totalCents);
    expect(call?.customerRef).toBe(USER_ID);
    expect(call?.orderRef).toBe(res.order.id);
  });

  it('persists status=authorized + authorizedAt set + settledAt null on sync-authorize', async () => {
    rig.aeropay.nextStatus = 'authorized';

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.paymentIntent.status).toBe('authorized');
    const row = rig.paymentTransactions.rows[0];
    expect(row?.status).toBe('authorized');
    expect(row?.authorizedAt).toEqual(PINNED_NOW);
    expect(row?.settledAt).toBeNull();
    expect(row?.failedAt).toBeNull();
    expect(row?.canceledAt).toBeNull();
  });

  it('hands a sync-settled payment to the webhook settlement handler (M-5)', async () => {
    rig.aeropay.nextStatus = 'settled';

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    // Recorded as authorized first, so the handler's replay guard does not
    // skip it; the handler then settles it with the settlement ledger.
    expect(rig.settlement.calls).toEqual([
      { aeropayPaymentId: res.paymentIntent.providerRef, occurredAt: PINNED_NOW },
    ]);
    expect(res.paymentIntent.status).toBe('settled');
    const row = rig.paymentTransactions.rows[0];
    expect(row?.status).toBe('settled');
    expect(row?.authorizedAt).toEqual(PINNED_NOW);
    expect(row?.settledAt).toEqual(PINNED_NOW);
  });

  it('still returns the order when sync settlement fails (the webhook retries it)', async () => {
    rig.aeropay.nextStatus = 'settled';
    rig.settlement.nextThrow = new RepositoryError('ledger down');

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.paymentIntent.status).toBe('authorized');
    expect(rig.eventEmitter.emit).toHaveBeenCalledTimes(1);
  });

  it('does not call the settlement handler for an authorized payment', async () => {
    rig.aeropay.nextStatus = 'authorized';
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    expect(rig.settlement.calls).toEqual([]);
  });

  it('persists raw response payload with the Aeropay payment id, status, and bank ref', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    const row = rig.paymentTransactions.rows[0];
    const raw = row?.rawResponse as {
      aeropayPaymentId: string;
      aeropayStatus: AeropayPaymentStatus;
      bankAccountId: string;
    };
    expect(raw.aeropayPaymentId).toMatch(/^pay_test_\d{6}$/);
    expect(raw.aeropayStatus).toBe('initiated');
    expect(raw.bankAccountId).toBe('apm_abc123');
  });

  it('throws 402 PaymentError and skips ledger writes when Aeropay returns failed on createPayment', async () => {
    rig.aeropay.nextStatus = 'failed';

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(PaymentError);
    await expect(promise).rejects.toMatchObject({
      code: 'PAYMENT_DECLINED',
      statusCode: 402,
      details: { aeropayStatus: 'failed' },
    });

    // The order was committed before the charge, so a decline moves it to
    // payment_failed through the transition chokepoint; the payment row is
    // failed with the Aeropay id, and no placement ledger is written.
    expect(rig.aeropay.createCalls).toHaveLength(1);
    const [row] = rig.paymentTransactions.rows;
    expect(row?.status).toBe('failed');
    expect(row?.providerRef).toMatch(/^pay_test_\d{6}$/);
    expect(row?.failureCode).toBe('aeropay_failed');
    expect(rig.ledgerEntries.rows).toHaveLength(0);
    const [order] = [...rig.orders.rows.values()];
    expect(order?.status).toBe('payment_failed');
    expect(rig.transitions.calls).toEqual([
      expect.objectContaining({
        orderId: order?.id,
        event: 'PAYMENT_FAILED',
        actor: { role: 'system' },
      }),
    ]);
    expect(rig.transitions.emitted).toHaveLength(1);
    // The vendor's new-order chime never fires for a declined order.
    expect(rig.eventEmitter.emit).not.toHaveBeenCalled();
    await expect(promise).rejects.toMatchObject({ details: { orderId: order?.id } });
  });

  it('still marks the payment failed when the order can no longer move to payment_failed', async () => {
    rig.aeropay.nextStatus = 'failed';
    rig.transitions.nextThrow = new OrderError('ORDER_INVALID_TRANSITION', 'already canceled');

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toMatchObject({ code: 'PAYMENT_DECLINED' });
    expect(rig.paymentTransactions.rows[0]?.status).toBe('failed');
    expect(rig.transitions.emitted).toEqual([]);
  });

  it('flags the payment for review and alerts when the failed order is already live', async () => {
    // Backstop for the M-4/M-9 regression: if the order is past `placed`
    // (the vendor accepted it) when the decline lands, it would otherwise be
    // fulfilled unpaid with nobody told.
    const alert = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    rig.aeropay.nextStatus = 'failed';
    rig.transitions.nextThrow = new OrderError('ORDER_INVALID_TRANSITION', 'already accepted');
    rig.transitions.movedTo = 'accepted';

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toMatchObject({ code: 'PAYMENT_DECLINED' });
    const [row] = rig.paymentTransactions.rows;
    expect(row?.status).toBe('failed');
    expect(row?.reviewReason).toBe('payment_failed_after_accept');
    expect(row?.reviewRequiredAt).toEqual(new Date(PINNED_NOW));
    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining('ALERT payment.failed_after_accept'),
    );
    alert.mockRestore();
  });

  it('does not flag a failed payment whose order was canceled meanwhile', async () => {
    rig.aeropay.nextStatus = 'failed';
    rig.transitions.nextThrow = new OrderError('ORDER_INVALID_TRANSITION', 'already canceled');

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toMatchObject({ code: 'PAYMENT_DECLINED' });
    expect(rig.paymentTransactions.rows[0]?.reviewRequiredAt).toBeNull();
  });

  it('propagates an unexpected transition failure', async () => {
    rig.aeropay.nextStatus = 'failed';
    rig.transitions.nextThrow = new RepositoryError('db down');

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });

  it('throws 402 PaymentError when Aeropay returns canceled on createPayment', async () => {
    rig.aeropay.nextStatus = 'canceled';

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(PaymentError);
    await expect(promise).rejects.toMatchObject({
      code: 'PAYMENT_DECLINED',
      statusCode: 402,
      details: { aeropayStatus: 'canceled' },
    });
  });

  it('retries a transport failure once under the same key and succeeds', async () => {
    rig.aeropay.nextThrow = new Error('ECONNRESET');

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.aeropay.createCalls).toHaveLength(2);
    expect(rig.aeropay.createCalls[0]?.idempotencyKey).toBe(
      rig.aeropay.createCalls[1]?.idempotencyKey,
    );
    expect(res.order.status).toBe('placed');
    expect(rig.ledgerEntries.rows).toHaveLength(2);
  });

  it('fails closed with ExternalServiceError(502) when the outcome stays unknown', async () => {
    rig.aeropay.throwTimes = 2;
    rig.aeropay.nextThrow = new Error('ECONNRESET');

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(ExternalServiceError);
    await expect(promise).rejects.toMatchObject({
      statusCode: 502,
      details: { service: 'aeropay' },
    });
    expect(rig.aeropay.createCalls).toHaveLength(2);
    const [row] = rig.paymentTransactions.rows;
    expect(row?.status).toBe('failed');
    expect(row?.failureCode).toBe('CHARGE_OUTCOME_UNKNOWN');
    expect([...rig.orders.rows.values()][0]?.status).toBe('payment_failed');
    expect(rig.ledgerEntries.rows).toHaveLength(0);
  });

  it('re-throws a DomainError from Aeropay unchanged (no ExternalServiceError wrapping)', async () => {
    const domainThrow = new PaymentError('PAYMENT_DECLINED', 'manual fixture', {});
    rig.aeropay.nextThrow = domainThrow;

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBe(domainThrow);
  });

  it('treats Aeropay returning refunded on createPayment as ExternalServiceError (contract violation)', async () => {
    rig.aeropay.nextStatus = 'refunded';

    const promise = rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });
    await expect(promise).rejects.toBeInstanceOf(ExternalServiceError);
    await expect(promise).rejects.toMatchObject({
      statusCode: 502,
      details: { service: 'aeropay' },
    });
  });
});

describe('CheckoutService.checkout — payment bypass (PAYMENTS_BYPASS_ENABLED)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig({ paymentsBypassEnabled: true });
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records a synthetic bypass payment without ever calling Aeropay', async () => {
    await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.aeropay.createCalls).toHaveLength(0);
    expect(rig.paymentTransactions.rows).toHaveLength(1);
    const row = rig.paymentTransactions.rows[0];
    expect(row?.provider).toBe('bypass');
    expect(row?.status).toBe('authorized');
    expect(row?.paymentMethodId).toBeNull();
    // providerRef is the payment_transactions id (satisfies UNIQUE(provider, provider_ref)).
    expect(row?.providerRef).toBe(row?.id);
    expect(row?.authorizedAt).toEqual(PINNED_NOW);
    expect(row?.settledAt).toBeNull();
    expect(row?.rawResponse).toMatchObject({ bypass: true, reason: 'PAYMENTS_BYPASS_ENABLED' });
  });

  it('projects a bypass payment intent the iOS client can discriminate on', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.paymentIntent.provider).toBe('bypass');
    expect(res.paymentIntent.status).toBe('authorized');
    expect(res.paymentIntent.amountCents).toBe(res.order.totalCents);
    expect(res.paymentIntent.providerRef).toBe(rig.paymentTransactions.rows[0]?.providerRef);
    expect(res.paymentIntent.clientSecret).toBeNull();
  });

  it('places the order in the vendor queue with the same totals as the charged path', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 500,
    });

    expect(res.order.status).toBe('placed');
    expect(res.order.subtotalCents).toBe(9000);
    expect(res.order.driverTipCents).toBe(500);
    expect(rig.orderEvents.rows[0]?.eventType).toBe('order_placed');
  });

  it('still writes the balanced placement ledger entries (customer DR / aeropay_clearing CR)', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(rig.ledgerEntries.rows).toHaveLength(2);
    const debits = rig.ledgerEntries.rows.reduce((s, e) => s + e.debitCents, 0);
    const credits = rig.ledgerEntries.rows.reduce((s, e) => s + e.creditCents, 0);
    expect(debits).toBe(credits);
    expect(debits).toBe(res.order.totalCents);
  });

  it('lets a user with NO linked payment method place an order', async () => {
    rig.paymentMethods.rows.clear();

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.order.status).toBe('placed');
    expect(res.paymentIntent.provider).toBe('bypass');
    expect(rig.aeropay.createCalls).toHaveLength(0);
  });

  it('never relaxes compliance — an over-limit edible cart still fails under bypass', async () => {
    rig.products.rows.clear();
    rig.listings.rows.clear();
    rig.items.rows.clear();
    rig.products.seed(
      makeProduct({
        productType: 'edible',
        thcMgPerUnit: '500.000',
        thcMgPerServing: '100.000',
        servingCount: 5,
        weightGramsPerUnit: '20.000',
      }),
    );
    rig.listings.seed(makeListing({ quantityAvailable: 10 }));
    rig.items.seed(makeCartItem({ quantity: 2 }));

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(ComplianceError);
    // No payment row written when compliance gates the order.
    expect(rig.paymentTransactions.rows).toHaveLength(0);
  });
});

describe('CheckoutService.getCapabilities', () => {
  it('reports the bypass on when constructed with the flag enabled', () => {
    const rig = makeRig({ paymentsBypassEnabled: true });

    expect(rig.service.getCapabilities()).toEqual({ paymentBypassEnabled: true });
  });

  it('reports the bypass off by default', () => {
    const rig = makeRig();

    expect(rig.service.getCapabilities()).toEqual({ paymentBypassEnabled: false });
  });
});

describe('CheckoutService.checkout — short code generation', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries when the first generated short code is already taken (global uniqueness)', async () => {
    let calls = 0;
    rig.orders.shortCodeExistsImpl = () => {
      calls += 1;
      return calls === 1; // first candidate collides, second is fresh
    };

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.order.shortCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
    expect(rig.orders.shortCodeChecks).toHaveLength(2);
    expect(res.order.shortCode).toBe(rig.orders.shortCodeChecks[1]?.code);
  });
});

describe('CheckoutService.checkout — RepositoryError invariants', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('throws RepositoryError when the principal user row is missing (JWT outlived the row)', async () => {
    rig.users.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });

  it('throws RepositoryError when the cart references a missing dispensary', async () => {
    rig.dispensaries.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });

  it('throws RepositoryError when a cart item references a dangling listing', async () => {
    rig.listings.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });

  it('throws RepositoryError when a listing references a dangling product', async () => {
    rig.products.rows.clear();

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });

  it('throws RepositoryError when inventory decrement returns null despite the FOR UPDATE lock', async () => {
    rig.listings.decrementReturnsNullOnce = true;

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toBeInstanceOf(RepositoryError);
  });
});

const CHECKOUT_PROMO_ID = '01935f3d-0000-7000-8000-0000000000f0';

function makeCheckoutPromo(overrides: Partial<PromoCode> = {}): PromoCode {
  const at = new Date('2026-05-01T00:00:00.000Z');
  return {
    id: CHECKOUT_PROMO_ID,
    code: 'SAVE10',
    type: 'percent',
    value: 10,
    scope: 'platform',
    dispensaryId: null,
    minSubtotalCents: 0,
    maxDiscountCents: null,
    startsAt: at,
    endsAt: new Date('2027-01-01T00:00:00.000Z'),
    maxRedemptions: null,
    maxRedemptionsPerUser: 1,
    active: true,
    createdBy: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

describe('CheckoutService.checkout — promo codes', () => {
  let rig: Rig;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
    rig.carts.seed(makeCart({ promoCodeId: CHECKOUT_PROMO_ID }));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies a valid platform promo: discount on the order, funder + redemption recorded', async () => {
    rig.promoCodes.seed(makeCheckoutPromo({ value: 10 }));

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    // 10% of the $90 subtotal.
    expect(res.order.discountCents).toBe(900);
    const orderRow = rig.orders.rows.get(res.order.id);
    expect(orderRow?.promoCodeId).toBe(CHECKOUT_PROMO_ID);
    expect(orderRow?.discountFundedBy).toBe('platform');
    expect(rig.promoRedemptions.created).toHaveLength(1);
    expect(rig.promoRedemptions.created[0]).toMatchObject({
      promoId: CHECKOUT_PROMO_ID,
      userId: USER_ID,
      orderId: res.order.id,
      amountAppliedCents: 900,
    });
    // total reconciles with the discount applied.
    expect(res.order.totalCents).toBe(
      res.order.subtotalCents +
        res.order.cannabisTaxCents +
        res.order.salesTaxCents +
        res.order.deliveryFeeCents +
        res.order.driverTipCents -
        res.order.discountCents,
    );
  });

  it('records a dispensary-funded promo with the dispensary funder', async () => {
    rig.promoCodes.seed(
      makeCheckoutPromo({ scope: 'dispensary', dispensaryId: DISPENSARY_ID, value: 5 }),
    );

    const res = await rig.service.checkout(USER_ID, CART_ID, {
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 0,
    });

    expect(res.order.discountCents).toBe(450);
    expect(rig.orders.rows.get(res.order.id)?.discountFundedBy).toBe('dispensary');
  });

  it('rolls back with the uniform PROMO_NOT_FOUND when the applied promo lapsed before checkout', async () => {
    rig.promoCodes.seed(makeCheckoutPromo({ endsAt: new Date('2026-05-01T00:00:00.000Z') }));

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toMatchObject({ code: 'PROMO_NOT_FOUND', statusCode: 422 });

    // No order, no redemption — the whole transaction rolled back.
    expect(rig.orders.rows.size).toBe(0);
    expect(rig.promoRedemptions.created).toHaveLength(0);
  });

  it('rolls back with PROMO_EXHAUSTED when the global cap is already reached', async () => {
    rig.promoCodes.seed(makeCheckoutPromo({ maxRedemptions: 5 }));
    rig.promoRedemptions.global.set(CHECKOUT_PROMO_ID, 5);

    await expect(
      rig.service.checkout(USER_ID, CART_ID, { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 }),
    ).rejects.toMatchObject({ code: 'PROMO_EXHAUSTED' });
    expect(rig.orders.rows.size).toBe(0);
  });
});

describe('CheckoutService.checkout — sellability gates inside the transaction (H-3)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 } as const;

  it.each([
    ['paused', { status: 'paused' as const }],
    ['onboarding', { status: 'onboarding' as const }],
    ['not accepting orders', { isAcceptingOrders: false }],
    ['soft-deleted', { deletedAt: new Date('2026-05-01T00:00:00.000Z') }],
  ])('rejects a %s dispensary with 409 and creates nothing', async (_label, overrides) => {
    rig.dispensaries.seed(makeDispensary(overrides));

    const promise = rig.service.checkout(USER_ID, CART_ID, body);
    await expect(promise).rejects.toBeInstanceOf(OrderingUnavailableError);
    await expect(promise).rejects.toMatchObject({
      code: 'DISPENSARY_NOT_ACCEPTING_ORDERS',
      statusCode: 409,
    });
    expect(rig.orders.rows.size).toBe(0);
    expect(rig.aeropay.createCalls).toEqual([]);
  });

  it('rejects a listing deactivated after it was carted (409 LISTING_UNAVAILABLE)', async () => {
    rig.listings.seed(makeListing({ quantityAvailable: 10, isActive: false }));

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'LISTING_UNAVAILABLE',
      statusCode: 409,
      details: { listingIds: [LISTING_ID] },
    });
    expect(rig.orders.rows.size).toBe(0);
  });

  it.each([
    ['inactive', { isActive: false }],
    ['deleted', { deletedAt: new Date('2026-05-10T00:00:00.000Z') }],
  ])('rejects a %s product (409 PRODUCT_UNAVAILABLE)', async (_label, overrides) => {
    rig.products.seed(makeProduct(overrides));

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'PRODUCT_UNAVAILABLE',
      statusCode: 409,
    });
    expect(rig.orders.rows.size).toBe(0);
  });

  it('rejects a cannabis line without a Metrc package tag (422)', async () => {
    rig.listings.seed(makeListing({ quantityAvailable: 10, metrcPackageTag: null }));

    const promise = rig.service.checkout(USER_ID, CART_ID, body);
    await expect(promise).rejects.toBeInstanceOf(ComplianceError);
    await expect(promise).rejects.toMatchObject({
      code: 'COMPLIANCE_PRODUCT_INVALID',
      statusCode: 422,
      details: { reason: 'METRC_PACKAGE_TAG_MISSING', listingIds: [LISTING_ID] },
    });
    expect(rig.orders.rows.size).toBe(0);
  });

  it('allows a non-cannabis accessory without a Metrc tag', async () => {
    rig.listings.seed(makeListing({ quantityAvailable: 10, metrcPackageTag: null }));
    rig.products.seed(
      makeProduct({
        productType: 'accessory',
        thcMgPerUnit: '0',
        cbdMgPerUnit: '0',
        weightGramsPerUnit: '0',
      }),
    );

    const res = await rig.service.checkout(USER_ID, CART_ID, body);
    expect(res.order.status).toBe('placed');
  });

  it('snapshots the listing Metrc package tag onto order_items', async () => {
    await rig.service.checkout(USER_ID, CART_ID, body);
    expect(rig.orderItems.rows[0]?.metrcPackageTag).toBe('1A4FF0100000022000000123');
  });
});

describe('CheckoutService.checkout — delivery address and geofence (H-2, L-17)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 } as const;

  it('rejects an address the server never validated (422 ADDRESS_NOT_VALIDATED)', async () => {
    rig.userAddresses.seed(makeUserAddress({ isValidated: false, validatedAt: null }));

    const promise = rig.service.checkout(USER_ID, CART_ID, body);
    await expect(promise).rejects.toBeInstanceOf(AddressValidationError);
    await expect(promise).rejects.toMatchObject({
      code: 'ADDRESS_NOT_VALIDATED',
      statusCode: 422,
    });
    expect(rig.orders.rows.size).toBe(0);
  });

  it('rejects an address whose region is not Minnesota', async () => {
    rig.userAddresses.seed(makeUserAddress({ region: 'WI' }));
    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'ADDRESS_REGION_NOT_SERVED',
    });
  });

  it('rejects an address outside the US', async () => {
    rig.userAddresses.seed(makeUserAddress({ country: 'CA' }));
    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'ADDRESS_REGION_NOT_SERVED',
    });
  });

  it('asks PostGIS and fails compliance when the database says outside the polygon', async () => {
    // The point IS inside the engine's polygon; only the database says no.
    rig.dispensaries.insidePolygon = false;

    const promise = rig.service.checkout(USER_ID, CART_ID, body);
    await expect(promise).rejects.toBeInstanceOf(ComplianceError);
    expect(rig.dispensaries.containsCalls).toEqual([
      { dispensaryId: DISPENSARY_ID, point: makeUserAddress().location },
    ]);
    expect(rig.orders.rows.size).toBe(0);
  });

  it('snapshots the PostGIS geofence answer on the order', async () => {
    const res = await rig.service.checkout(USER_ID, CART_ID, body);
    const geofence = res.complianceCheck.rules.find((r) => r.rule === 'delivery_geofence');
    expect(geofence?.details).toMatchObject({
      method: 'postgis',
      databaseInside: true,
      rayCastInside: true,
    });
    const order = rig.orders.rows.get(res.order.id);
    expect(order?.complianceCheckPayload).toEqual(res.complianceCheck);
  });
});

describe('CheckoutService.checkout — Idempotency-Key (M-4)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { deliveryAddressId: ADDRESS_ID, driverTipCents: 300 } as const;

  it('binds the key to the order and replays it on retry without a second order or charge', async () => {
    const first = await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    expect(rig.orders.idempotencyKeys.get(`${USER_ID}:key-1`)).toEqual({
      orderId: first.order.id,
      cartId: CART_ID,
    });

    const second = await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');

    expect(second.order.id).toBe(first.order.id);
    expect(second.paymentIntent).toEqual(first.paymentIntent);
    expect(second.complianceCheck).toEqual(first.complianceCheck);
    expect(rig.orders.rows.size).toBe(1);
    expect(rig.aeropay.createCalls).toHaveLength(1);
    expect(rig.eventEmitter.emit).toHaveBeenCalledTimes(1);
  });

  it('replays a declined checkout as 402 without charging again', async () => {
    rig.aeropay.nextStatus = 'failed';
    await expect(rig.service.checkout(USER_ID, CART_ID, body, 'key-1')).rejects.toMatchObject({
      code: 'PAYMENT_DECLINED',
    });
    await expect(rig.service.checkout(USER_ID, CART_ID, body, 'key-1')).rejects.toMatchObject({
      code: 'PAYMENT_DECLINED',
      statusCode: 402,
    });
    expect(rig.aeropay.createCalls).toHaveLength(1);
  });

  it('resumes a charge the first attempt never recorded, under the same Aeropay key', async () => {
    // Simulate a first attempt that died after phase 1 committed but before
    // the charge was recorded (e.g. the process was killed mid-request):
    // put the payment row back to pending and drop the placement ledger.
    const first = await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    const row = rig.paymentTransactions.rows[0];
    if (row === undefined) throw new TypeError('missing payment row');
    rig.paymentTransactions.rows[0] = {
      ...row,
      status: 'initiated',
      providerRef: `pending:${row.id}`,
    };
    rig.ledgerEntries.rows.length = 0;

    const resumed = await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');

    expect(resumed.order.id).toBe(first.order.id);
    expect(rig.aeropay.createCalls).toHaveLength(2);
    expect(rig.aeropay.createCalls[1]?.idempotencyKey).toBe(`checkout:${first.order.id}`);
    // Aeropay coalesced to the same payment.
    expect(resumed.paymentIntent.providerRef).toBe(first.paymentIntent.providerRef);
    expect(rig.ledgerEntries.rows).toHaveLength(2);
  });

  it('rejects reuse of a key for a different checkout (422)', async () => {
    await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    await expect(
      rig.service.checkout(USER_ID, CART_ID, { ...body, driverTipCents: 900 }, 'key-1'),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 422 });
  });

  it.each(['', 'has space', 'x'.repeat(256), 'tab\tkey'])(
    'rejects a malformed key %j (422)',
    async (key) => {
      await expect(rig.service.checkout(USER_ID, CART_ID, body, key)).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_INVALID',
        statusCode: 422,
      });
      expect(rig.orders.rows.size).toBe(0);
    },
  );

  it('resolves to the winner when a concurrent request claims the key first', async () => {
    const winner = await rig.service.checkout(USER_ID, CART_ID, body);
    seedHappyPath(rig);
    rig.orders.recordKeyThrows = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint_name: 'checkout_idempotency_keys_pkey',
    });
    rig.orders.onRecordKeyConflict = () => {
      rig.orders.idempotencyKeys.set(`${USER_ID}:key-1`, {
        orderId: winner.order.id,
        cartId: CART_ID,
      });
    };

    const res = await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');

    expect(res.order.id).toBe(winner.order.id);
    expect(rig.aeropay.createCalls).toHaveLength(1);
  });

  it('resolves to the winner when the cart was already consumed by the same key', async () => {
    const winner = await rig.service.checkout(USER_ID, CART_ID, body);
    // The cart is gone; a racing duplicate that saw no key at its first
    // lookup now finds the winner's binding.
    let lookups = 0;
    const original = rig.orders.findByCheckoutIdempotencyKey.bind(rig.orders);
    rig.orders.findByCheckoutIdempotencyKey = (userId, key) => {
      lookups += 1;
      if (lookups === 1) return Promise.resolve(null);
      rig.orders.idempotencyKeys.set(`${USER_ID}:key-1`, {
        orderId: winner.order.id,
        cartId: CART_ID,
      });
      return original(userId, key);
    };

    const res = await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    expect(res.order.id).toBe(winner.order.id);
  });

  it('still 404s a missing cart when no order holds the key', async () => {
    rig.carts.rows.clear();
    await expect(rig.service.checkout(USER_ID, CART_ID, body, 'key-1')).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe('CheckoutService.checkout — failed charges restore stock (M-4 review)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 } as const;

  it('puts the decremented stock back when the charge is declined', async () => {
    rig.aeropay.nextStatus = 'failed';

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'PAYMENT_DECLINED',
    });

    const [order] = [...rig.orders.rows.values()];
    expect(rig.inventoryRestorations.calls).toEqual([
      { orderId: order?.id, toStatus: 'payment_failed' },
    ]);
    expect(rig.listings.rows.get(LISTING_ID)?.quantityAvailable).toBe(10);
  });

  it('puts the stock back when the charge outcome stays unknown', async () => {
    rig.aeropay.throwTimes = 2;
    rig.aeropay.nextThrow = new Error('ECONNRESET');

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toBeInstanceOf(
      ExternalServiceError,
    );
    expect(rig.listings.rows.get(LISTING_ID)?.quantityAvailable).toBe(10);
  });

  it('leaves stock to whoever moved the order when it can no longer become payment_failed', async () => {
    rig.aeropay.nextStatus = 'failed';
    rig.transitions.nextThrow = new OrderError('ORDER_INVALID_TRANSITION', 'already canceled');

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'PAYMENT_DECLINED',
    });
    expect(rig.inventoryRestorations.calls).toEqual([]);
    expect(rig.listings.rows.get(LISTING_ID)?.quantityAvailable).toBe(8);
  });
});

describe('CheckoutService.checkout — order no longer payable (M-4 review)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { deliveryAddressId: ADDRESS_ID, driverTipCents: 300 } as const;

  /** First attempt commits phase 1, then "dies" before recording the charge. */
  async function placeThenDropCharge(): Promise<string> {
    const first = await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    const row = rig.paymentTransactions.rows[0];
    if (row === undefined) throw new TypeError('missing payment row');
    rig.paymentTransactions.rows[0] = {
      ...row,
      status: 'initiated',
      providerRef: `pending:${row.id}`,
    };
    rig.ledgerEntries.rows.length = 0;
    rig.aeropay.createCalls.length = 0;
    vi.mocked(rig.eventEmitter.emit).mockClear();
    return first.order.id;
  }

  it('does not resume a pending charge for an order canceled in the meantime (409)', async () => {
    const orderId = await placeThenDropCharge();
    rig.orders.setStatus(orderId, 'canceled');

    const promise = rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    await expect(promise).rejects.toBeInstanceOf(CheckoutOrderNotPayableError);
    await expect(promise).rejects.toMatchObject({
      code: 'ORDER_NOT_PAYABLE',
      statusCode: 409,
      details: { orderId, status: 'canceled' },
    });

    expect(rig.aeropay.createCalls).toEqual([]);
    const [row] = rig.paymentTransactions.rows;
    expect(row?.status).toBe('failed');
    expect(row?.failureCode).toBe('ORDER_NOT_PAYABLE');
    expect(rig.ledgerEntries.rows).toEqual([]);
    expect(rig.eventEmitter.emit).not.toHaveBeenCalled();

    // A further replay keeps answering 409 and still never charges.
    await expect(rig.service.checkout(USER_ID, CART_ID, body, 'key-1')).rejects.toMatchObject({
      code: 'ORDER_NOT_PAYABLE',
    });
    expect(rig.aeropay.createCalls).toEqual([]);
  });

  it('re-reads the order right before charging and skips a canceled one', async () => {
    // The order is canceled between phase 1 and the charge.
    rig.orders.onFindById = (id) => rig.orders.setStatus(id, 'canceled');

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'ORDER_NOT_PAYABLE',
    });
    expect(rig.aeropay.createCalls).toEqual([]);
    expect(rig.paymentTransactions.rows[0]?.failureCode).toBe('ORDER_NOT_PAYABLE');
    expect(rig.eventEmitter.emit).not.toHaveBeenCalled();
  });
});

describe('CheckoutService.checkout — concurrent attempts on one order (M-4 review)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { deliveryAddressId: ADDRESS_ID, driverTipCents: 0 } as const;

  /** Lets a "concurrent attempt" resolve the payment row mid-charge. */
  function concurrentlyResolve(patch: Partial<PaymentTransaction>): void {
    const original = rig.aeropay.createPayment;
    rig.aeropay.createPayment = async (input) => {
      const result = await original(input);
      const row = rig.paymentTransactions.rows[0];
      if (row !== undefined) rig.paymentTransactions.rows[0] = { ...row, ...patch };
      return result;
    };
  }

  it('emits ORDER_PLACED only from the attempt that recorded the charge', async () => {
    concurrentlyResolve({ status: 'authorized', providerRef: 'pay_test_000001' });

    const res = await rig.service.checkout(USER_ID, CART_ID, body);

    expect(res.paymentIntent.status).toBe('authorized');
    expect(res.order.status).toBe('placed');
    expect(rig.eventEmitter.emit).not.toHaveBeenCalled();
    // The winner wrote the placement ledger; this attempt wrote nothing.
    expect(rig.ledgerEntries.rows).toEqual([]);
  });

  it('reports the winner failure and reverses its own accepted charge after an unknown-outcome loss', async () => {
    concurrentlyResolve({ status: 'failed', failureCode: 'CHARGE_OUTCOME_UNKNOWN' });
    rig.aeropay.nextStatus = 'authorized';

    const promise = rig.service.checkout(USER_ID, CART_ID, body);
    await expect(promise).rejects.toBeInstanceOf(ExternalServiceError);
    await expect(promise).rejects.toMatchObject({ statusCode: 502 });

    const [order] = [...rig.orders.rows.values()];
    expect(rig.settlement.reversals).toEqual([
      { aeropayPaymentId: 'pay_test_000001', orderId: order?.id },
    ]);
    expect(rig.eventEmitter.emit).not.toHaveBeenCalled();
    expect(rig.ledgerEntries.rows).toEqual([]);
  });

  it('still answers 502 when that reversal fails (the webhook retries it)', async () => {
    concurrentlyResolve({ status: 'failed', failureCode: 'CHARGE_OUTCOME_UNKNOWN' });
    rig.aeropay.nextStatus = 'authorized';
    rig.settlement.reversalThrows = new ExternalServiceError('aeropay', 'down');

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      statusCode: 502,
    });
    expect(rig.settlement.reversals).toHaveLength(1);
  });

  it('maps a winner decline to 402 without reversing anything', async () => {
    concurrentlyResolve({ status: 'failed', failureCode: 'aeropay_failed' });
    rig.aeropay.nextStatus = 'authorized';

    await expect(rig.service.checkout(USER_ID, CART_ID, body)).rejects.toMatchObject({
      code: 'PAYMENT_DECLINED',
      statusCode: 402,
    });
    expect(rig.settlement.reversals).toEqual([]);
  });

  it('returns the accepted payment when this attempt saw a decline but the winner recorded success', async () => {
    concurrentlyResolve({ status: 'authorized', providerRef: 'pay_test_000001' });
    rig.aeropay.nextStatus = 'failed';

    const res = await rig.service.checkout(USER_ID, CART_ID, body);

    expect(res.paymentIntent.status).toBe('authorized');
    expect(rig.transitions.calls).toEqual([]);
    expect(rig.inventoryRestorations.calls).toEqual([]);
  });
});

describe('CheckoutService.checkout — Idempotency-Key replay shapes (M-4 review)', () => {
  let rig: Rig;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    rig = makeRig();
    seedHappyPath(rig);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const body = { deliveryAddressId: ADDRESS_ID, driverTipCents: 300 } as const;

  it('replays an unknown charge outcome as the same 502, not a 402', async () => {
    rig.aeropay.throwTimes = 2;
    rig.aeropay.nextThrow = new Error('ECONNRESET');
    const first = rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    await expect(first).rejects.toMatchObject({ statusCode: 502 });

    const replay = rig.service.checkout(USER_ID, CART_ID, body, 'key-1');
    await expect(replay).rejects.toBeInstanceOf(ExternalServiceError);
    await expect(replay).rejects.toMatchObject({
      statusCode: 502,
      details: { service: 'aeropay' },
    });
    expect(rig.aeropay.createCalls).toHaveLength(2);
  });

  it('refuses a key replayed against a different cart (422)', async () => {
    await rig.service.checkout(USER_ID, CART_ID, body, 'key-1');

    await expect(
      rig.service.checkout(USER_ID, '01935f3d-0000-7000-8000-0000000000c2', body, 'key-1'),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 422 });
    expect(rig.orders.rows.size).toBe(1);
  });
});
