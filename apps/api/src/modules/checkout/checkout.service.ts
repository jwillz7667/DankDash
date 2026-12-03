/**
 * Checkout service — owns `POST /v1/carts/:id/checkout`, the single most
 * important transaction in the system.
 *
 * The flow is split in two so no database lock is ever held across the
 * Aeropay HTTP call (audit M-4):
 *
 *   PHASE 1, one `db.transaction(...)`: everything that decides whether the
 *   order may exist, and the order itself. If any step throws, every write
 *   rolls back; there is no partial state.
 *
 *     1.  Lock the cart row FOR UPDATE under the caller's userId. Cross-user
 *         and missing ids are the same 404.
 *     2.  Reject an expired cart (410 Gone).
 *     3.  Resolve the optional "schedule for later" slot.
 *     4.  Address: owned, not deleted, validated by the server-side geocoder
 *         and in Minnesota (audit H-2), else 404 / 422.
 *     5.  Dispensary: `active`, not deleted, accepting orders (audit H-3),
 *         else 409.
 *     6.  Empty cart → 422.
 *     7.  Hydrate lines (items + listings FOR UPDATE + products) and re-check
 *         every line is sellable: active listing of this dispensary, active
 *         and undeleted product (409), Metrc package tag on cannabis (422).
 *     8.  Inventory per line → 409 with every shortage listed.
 *     9.  Geofence: PostGIS `ST_Contains(delivery_polygon, point)` inside the
 *         transaction, fed into the compliance engine (audit L-17).
 *     10. Compliance evaluation (server-authoritative) → 422 on failure.
 *     11. Promo (re-locked, re-counted) and pricing.
 *     12. Resolve the funding source (402 when there is none), before any
 *         write, so an unpayable checkout creates nothing.
 *     13. Insert the order with a globally unique short code (savepoint
 *         retry on a 23505 race, audit L-13), bind the client's
 *         Idempotency-Key, insert order_items (with the listing's Metrc tag),
 *         the `order_placed` event and the promo redemption, decrement
 *         inventory, delete the cart.
 *     14. Persist the `payment_transactions` row. Aeropay: `initiated` with a
 *         pending provider ref. Bypass (test mode): `authorized` plus the
 *         placement ledger pair, and the checkout is complete.
 *
 *   PHASE 2, after commit: charge Aeropay with an idempotency key derived
 *   from the order id, so every attempt for this order (a client retry with
 *   the same Idempotency-Key, a resume after a crash) coalesces upstream to
 *   one payment. Right before the charge the order is re-read: if it is no
 *   longer `placed` (canceled while a resumed charge was pending), the
 *   pending payment row is failed `ORDER_NOT_PAYABLE` and nothing is charged
 *   (409).
 *
 *     - Accepted: a second short transaction records the provider ref and
 *       status (first-wins conditional UPDATE) and writes the placement
 *       ledger pair. A synchronously settled payment is then handed to the
 *       same settlement handler the webhook uses, so the settlement ledger is
 *       written (audit M-5). Only now, and only from the request whose
 *       conditional UPDATE recorded the charge, is `ORDER_PLACED` emitted; a
 *       concurrent duplicate re-reads and returns what the winner wrote.
 *     - Declined: the payment row becomes `failed`, the promo redemption is
 *       released, the order moves to `payment_failed` through
 *       OrderTransitionService (the only status chokepoint) and its stock is
 *       put back through the shared one-shot restoration ledger, all in one
 *       transaction; then 402 PAYMENT_DECLINED with the order id.
 *     - Outcome unknown (transport error): the charge is retried once with
 *       the same key. If it is still unknown the payment is failed the same
 *       way with `CHARGE_OUTCOME_UNKNOWN` (fail closed, the order is never
 *       fulfilled unpaid) and a 502 is returned. If Aeropay did create the
 *       payment, its webhooks match this row by `order_ref` and the payment
 *       is reversed (PaymentMethodsService); a concurrent attempt that saw it
 *       accepted reverses it directly.
 *
 * Idempotency: with an `Idempotency-Key` header, a retry returns the order
 * the first attempt created (or the same 402 / 502 / 409 failure), resuming
 * the charge if the first attempt died before recording it. The key is bound
 * to the cart, address and tip it was first used with; anything else is 422.
 * Concurrent duplicates serialize on the cart lock and the key's primary key.
 */
import { type AeropayPayment } from '@dankdash/aeropay';
import {
  evaluateCart,
  MN_DEFAULT_TIMEZONE,
  type CartLine,
  type ComplianceEvaluation,
  type DispensaryHours,
  type EvaluationContext,
} from '@dankdash/compliance';
import {
  CHECKOUT_IDEMPOTENCY_KEY_CONSTRAINT,
  CHECKOUT_OUTCOME_UNKNOWN_CODE,
  CHECKOUT_PENDING_PROVIDER_REF_PREFIX,
  ORDER_NOT_PAYABLE_FAILURE_CODE as DB_ORDER_NOT_PAYABLE_FAILURE_CODE,
  isFailedTerminalOrderStatus,
  isUniqueViolation,
  newId,
  type CartItem,
  type CartItemsRepository,
  type CartsRepository,
  type CheckoutIdempotencyMatch,
  type Database,
  type DispensariesRepository,
  type DispensaryListing,
  type DispensaryListingsRepository,
  type LedgerEntriesRepository,
  type Order,
  type OrderEventsRepository,
  type OrderItem,
  type OrderInventoryRestorationsRepository,
  type OrderItemsRepository,
  type OrdersRepository,
  type PaymentMethod,
  type PaymentMethodsRepository,
  type PaymentStatus,
  type PaymentTransaction,
  type PaymentTransactionsRepository,
  type Product,
  type ProductsRepository,
  type PromoCodesRepository,
  type PromoRedemptionsRepository,
  type User,
  type UserAddress,
  type UserAddressesRepository,
  type UsersRepository,
} from '@dankdash/db';
import { OrderError } from '@dankdash/orders';
import { computeOrderTotals, type PricingLine } from '@dankdash/pricing';
import { evaluatePromo, type PromoScope } from '@dankdash/promotions';
import {
  ComplianceError,
  DomainError,
  ExternalServiceError,
  InventoryError,
  NotFoundError,
  PaymentError,
  RepositoryError,
  ValidationError,
  type ErrorDetails,
} from '@dankdash/types';
import { generateShortCode } from '@dankdash/utils';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Decimal } from 'decimal.js';
import { ValidateCartResponseSchema } from '../cart/dto/index.js';
import {
  CartExpiredError,
  assertDispensaryAcceptingOrders,
  assertLinesSellable,
} from '../cart/ordering-availability.js';
import {
  AddressValidationError,
  SERVED_COUNTRY,
  SERVED_REGION,
  normalizeRegion,
} from '../geocoding/address-verification.js';
import { ORDER_PLACED_EVENT, OrderPlacedEvent } from '../orders/order-placed.events.js';
import { AEROPAY_CLIENT, type AeropayClientLike } from '../payments/tokens.js';
import { promoErrorForReason, promoRowToDefinition } from '../promotions/promo.mapper.js';
import { assertScheduledDispatchWithinHours, resolveScheduledFor } from './scheduled-window.js';
import type {
  CheckoutCapabilitiesResponse,
  CheckoutRequest,
  CheckoutResponse,
  OrderItemResponse,
  OrderResponse,
  PaymentIntentResponse,
} from './dto/index.js';
import type { OrderTransitionedEvent } from '../orders/order-transition.events.js';
import type { OrderTransitionService } from '../orders/order-transition.service.js';
import type { Polygon } from 'geojson';

export { CartExpiredError } from '../cart/ordering-availability.js';

export interface CheckoutScopedRepos {
  readonly carts: CartsRepository;
  readonly items: CartItemsRepository;
  readonly listings: DispensaryListingsRepository;
  readonly dispensaries: DispensariesRepository;
  readonly users: UsersRepository;
  readonly userAddresses: UserAddressesRepository;
  readonly products: ProductsRepository;
  readonly orders: OrdersRepository;
  readonly orderItems: OrderItemsRepository;
  readonly orderEvents: OrderEventsRepository;
  readonly paymentTransactions: PaymentTransactionsRepository;
  readonly paymentMethods: PaymentMethodsRepository;
  readonly ledgerEntries: LedgerEntriesRepository;
  readonly promoCodes: PromoCodesRepository;
  readonly promoRedemptions: PromoRedemptionsRepository;
  readonly inventoryRestorations: OrderInventoryRestorationsRepository;
}

export type CheckoutScopedReposFactory = (db: Database) => CheckoutScopedRepos;

/**
 * Payment-side handlers shared with the Aeropay webhook
 * (`PaymentMethodsService`).
 *
 * - `settleAeropayPayment`: checkout calls it when `createPayment` reports
 *   `settled` synchronously, so that rare path gets the same settlement
 *   ledger as the webhook path (audit M-5).
 * - `reverseOutcomeUnknownCharge`: checkout calls it when it holds an
 *   accepted Aeropay payment for an order whose payment a concurrent attempt
 *   already failed closed as `CHARGE_OUTCOME_UNKNOWN`. The same reversal runs
 *   from the webhook when Aeropay reports that payment later.
 */
export interface PaymentSettlementPort {
  settleAeropayPayment(aeropayPaymentId: string, occurredAt: Date): Promise<void>;
  reverseOutcomeUnknownCharge(aeropayPaymentId: string, orderId: string): Promise<void>;
}

export type CheckoutOrderTransitions = Pick<
  OrderTransitionService,
  'transitionWithinTx' | 'emitDeferred'
>;

/**
 * Authoritative promo outcome resolved inside the checkout transaction. `null`
 * when no promo is attached to the cart.
 */
interface ResolvedPromo {
  readonly promoId: string;
  readonly discountCents: number;
  readonly fundedBy: PromoScope;
}

type LinkedPaymentMethod = PaymentMethod & { readonly aeropayPaymentMethodRef: string };

/** What phase 1 hands to phase 2. */
interface PlacedOrder {
  readonly order: Order;
  readonly orderItems: readonly OrderItem[];
  readonly payment: PaymentTransaction;
  readonly complianceCheck: CheckoutResponse['complianceCheck'];
  /** `null` for the bypass path, whose checkout completes in phase 1. */
  readonly paymentMethod: LinkedPaymentMethod | null;
}

/**
 * `payment_transactions.provider_ref` is NOT NULL and UNIQUE per provider.
 * Until Aeropay has answered, the row carries this placeholder (unique
 * because it embeds the row id); it is replaced with the Aeropay payment id
 * when the charge is recorded.
 */
export const PENDING_PROVIDER_REF_PREFIX = CHECKOUT_PENDING_PROVIDER_REF_PREFIX;

/**
 * `failure_code` of a pending checkout charge abandoned because the order
 * stopped being payable before it was charged. Shared with the failed-order
 * reversal in `@dankdash/db`, which resolves stale placeholder rows the same way.
 */
export const ORDER_NOT_PAYABLE_FAILURE_CODE = DB_ORDER_NOT_PAYABLE_FAILURE_CODE;

/**
 * Aeropay idempotency key for an order's charge. Derived from the order id so
 * every attempt to charge this order coalesces upstream to one payment.
 */
export function checkoutChargeIdempotencyKey(orderId: string): string {
  return `checkout:${orderId}`;
}

/** Client `Idempotency-Key` header: 1-255 printable ASCII characters. */
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/u;

/**
 * 422 for a malformed `Idempotency-Key`, or a key reused for a different
 * checkout (different address or tip than the order it already produced).
 */
export class CheckoutIdempotencyError extends DomainError {
  public readonly code: 'IDEMPOTENCY_KEY_INVALID' | 'IDEMPOTENCY_KEY_REUSED';
  public readonly statusCode = 422;

  constructor(
    code: 'IDEMPOTENCY_KEY_INVALID' | 'IDEMPOTENCY_KEY_REUSED',
    message: string,
    details: ErrorDetails = {},
  ) {
    super(message, details);
    this.code = code;
  }
}

/**
 * 409: the order this checkout created is no longer `placed` (e.g. it was
 * canceled while its charge was still pending), so it is not charged.
 */
export class CheckoutOrderNotPayableError extends DomainError {
  public readonly code = 'ORDER_NOT_PAYABLE';
  public readonly statusCode = 409;

  constructor(orderId: string, status: string) {
    super(`Order ${orderId} is ${status} and can no longer be paid for`, { orderId, status });
  }
}

type ChargeOutcome =
  | { readonly kind: 'accepted'; readonly payment: AeropayPayment }
  | { readonly kind: 'declined'; readonly payment: AeropayPayment };

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly db: Database,
    private readonly reposFor: CheckoutScopedReposFactory,
    @Inject(AEROPAY_CLIENT) private readonly aeropay: AeropayClientLike,
    /**
     * Test-only payment bypass (env `PAYMENTS_BYPASS_ENABLED`, default
     * `false`). When on, the real Aeropay charge and the linked-bank-account
     * requirement are skipped. Never relaxes compliance.
     */
    private readonly paymentsBypassEnabled: boolean,
    private readonly eventEmitter: EventEmitter2,
    private readonly orderTransitions: CheckoutOrderTransitions,
    private readonly settlement: PaymentSettlementPort,
  ) {}

  /**
   * Advertises checkout-time capabilities to the client. Currently a single
   * bit: whether the test-only payment bypass is active. The value is the
   * *same* injected flag `checkout()` enforces, so a client can never be told
   * it may place a bypassed order while the server would still demand
   * payment (or vice-versa). Synchronous — no I/O, no tx.
   */
  getCapabilities(): CheckoutCapabilitiesResponse {
    return { paymentBypassEnabled: this.paymentsBypassEnabled };
  }

  async checkout(
    userId: string,
    cartId: string,
    body: CheckoutRequest,
    idempotencyKey?: string,
  ): Promise<CheckoutResponse> {
    const key = parseIdempotencyKey(idempotencyKey);
    if (key !== null) {
      const existing = await this.reposFor(this.db).orders.findByCheckoutIdempotencyKey(
        userId,
        key,
      );
      if (existing !== null) return this.resumeExisting(existing, cartId, body);
    }

    let placed: PlacedOrder;
    try {
      placed = await this.placeOrder(userId, cartId, body, key);
    } catch (err) {
      // A concurrent request with the same key won: either it claimed the
      // key first (primary-key violation) or it already consumed the cart
      // (the cart lock released onto a deleted row). Resolve to its order.
      if (
        key !== null &&
        (isUniqueViolation(err, CHECKOUT_IDEMPOTENCY_KEY_CONSTRAINT) || isCartNotFound(err))
      ) {
        const winner = await this.reposFor(this.db).orders.findByCheckoutIdempotencyKey(
          userId,
          key,
        );
        if (winner !== null) return this.resumeExisting(winner, cartId, body);
      }
      throw err;
    }

    if (placed.paymentMethod === null) {
      this.emitPlaced(placed.order);
      return projectCheckout(
        placed.order,
        placed.orderItems,
        placed.payment,
        placed.complianceCheck,
      );
    }
    return this.collectAeropayPayment(placed, placed.paymentMethod);
  }

  /** Phase 1. See the file header for the numbered steps. */
  private async placeOrder(
    userId: string,
    cartId: string,
    body: CheckoutRequest,
    idempotencyKey: string | null,
  ): Promise<PlacedOrder> {
    return this.db.transaction(async (tx) => {
      const scoped = this.reposFor(tx);

      // Step 1.
      const cart = await scoped.carts.findByIdForUserForUpdate(cartId, userId);
      if (cart === null) {
        throw new NotFoundError('Cart', cartId);
      }

      // Step 2.
      const now = new Date();
      if (cart.expiresAt.getTime() <= now.getTime()) {
        throw new CartExpiredError(cartId, cart.expiresAt);
      }

      // Step 3. `null` = ASAP. Fail fast on an out-of-bounds slot.
      const scheduledFor = resolveScheduledFor(body.scheduledFor, now);

      // Step 4. Ownership failures share the 404 shape; an address the
      // server never geocoded (or one outside MN) cannot be delivered to.
      const address = await scoped.userAddresses.findById(body.deliveryAddressId);
      if (address?.userId !== userId || address.deletedAt !== null) {
        throw new NotFoundError('UserAddress', body.deliveryAddressId);
      }
      assertDeliverableAddress(address);

      // Step 5.
      const [user, dispensary] = await Promise.all([
        scoped.users.findById(userId),
        scoped.dispensaries.findById(cart.dispensaryId),
      ]);
      if (user === null) {
        // JWT outlived the user row: a 500-class invariant violation.
        throw new RepositoryError(`user ${userId} not found during checkout`);
      }
      if (dispensary === null) {
        throw new RepositoryError(`dispensary ${cart.dispensaryId} not found during checkout`);
      }
      assertDispensaryAcceptingOrders(dispensary);
      // A scheduled order is released to dispatch ahead of its slot; that
      // release must not land before the store's (state-capped) open time.
      assertScheduledDispatchWithinHours(
        scheduledFor,
        dispensary.hoursJson as DispensaryHours,
        MN_DEFAULT_TIMEZONE,
      );

      // Step 6.
      const items = await scoped.items.listForCart(cart.id);
      if (items.length === 0) {
        throw new ValidationError('Cart is empty; cannot checkout an empty cart', {
          cartId,
        });
      }

      // Step 7. Rows re-read inside the tx (listings under FOR UPDATE), so a
      // listing delisted or a product recalled after cart-add is caught here.
      const hydrated = await this.hydrateLines(scoped, items);
      assertLinesSellable(cart.dispensaryId, hydrated);

      // Step 8.
      const shortages = hydrated.filter(
        (line) => line.listing.quantityAvailable < line.item.quantity,
      );
      if (shortages.length > 0) {
        throw new InventoryError('One or more cart lines have insufficient inventory', {
          shortages: shortages.map((s) => ({
            listingId: s.listing.id,
            requested: s.item.quantity,
            available: s.listing.quantityAvailable,
          })),
        });
      }

      // Step 9. The authoritative geofence answer comes from PostGIS.
      const insidePolygon = await scoped.dispensaries.deliveryPolygonContains(
        dispensary.id,
        address.location,
      );

      // Step 10. For a scheduled order the sale-time rules evaluate at
      // `scheduledFor`.
      const evaluation = evaluateCart(
        this.buildEvaluationContext({
          user,
          dispensary,
          address,
          lines: hydrated.map((h) => h.cartLine),
          scheduledFor,
          insidePolygon,
        }),
      );
      const complianceCheck = serializeEvaluation(evaluation);
      if (!evaluation.passed) {
        throw new ComplianceError(
          'COMPLIANCE_EVALUATION_FAILED',
          'Cart fails one or more compliance checks',
          { evaluation: complianceCheck },
        );
      }

      // Step 11.
      const subtotalCents = hydrated.reduce(
        (sum, line) => sum + line.item.unitPriceCents * line.item.quantity,
        0,
      );
      const resolvedPromo = await this.resolvePromo(scoped, cart, userId, subtotalCents, now);
      const pricing = computeOrderTotals(
        hydrated.map(
          (line): PricingLine => ({
            unitPriceCents: line.item.unitPriceCents,
            quantity: line.item.quantity,
            productType: line.product.productType,
          }),
        ),
        {
          deliveryFeeCents: 0,
          driverTipCents: body.driverTipCents,
          discountCents: resolvedPromo?.discountCents ?? 0,
        },
      );

      // Step 12.
      const paymentMethod = this.paymentsBypassEnabled
        ? null
        : await this.resolveActiveAeropayMethod(scoped, userId, body);

      // Step 13.
      const order = await scoped.orders.createWithUniqueShortCode(
        {
          userId,
          dispensaryId: cart.dispensaryId,
          deliveryAddressId: address.id,
          status: 'placed',
          statusChangedAt: now,
          subtotalCents: pricing.totals.subtotalCents,
          cannabisTaxCents: pricing.totals.cannabisTaxCents,
          salesTaxCents: pricing.totals.salesTaxCents,
          deliveryFeeCents: pricing.totals.deliveryFeeCents,
          driverTipCents: pricing.totals.driverTipCents,
          discountCents: pricing.totals.discountCents,
          promoCodeId: resolvedPromo?.promoId ?? null,
          discountFundedBy: resolvedPromo?.fundedBy ?? null,
          totalCents: pricing.totals.totalCents,
          complianceCheckPayload: complianceCheck,
          deliveryAddressSnapshot: serializeAddress(address, body.deliveryInstructions),
          scheduledFor,
          placedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        generateShortCode,
      );
      if (idempotencyKey !== null) {
        await scoped.orders.recordCheckoutIdempotencyKey(userId, idempotencyKey, order.id, cart.id);
      }

      const orderItems = await scoped.orderItems.createMany(
        hydrated.map((line, idx) => {
          const lineResult = pricing.lines[idx];
          if (lineResult === undefined) {
            // One pricing result per input line, in order. A mismatch is a
            // programmer error in `computeOrderTotals`.
            throw new RepositoryError(
              `pricing.lines[${String(idx)}] missing for order item; check computeOrderTotals`,
            );
          }
          const weightTotal = new Decimal(line.product.weightGramsPerUnit).times(
            line.item.quantity,
          );
          const thcTotal = new Decimal(line.product.thcMgPerUnit).times(line.item.quantity);
          const cbdTotal = new Decimal(line.product.cbdMgPerUnit).times(line.item.quantity);
          return {
            orderId: order.id,
            listingId: line.listing.id,
            productSnapshot: serializeProductSnapshot(line.product, line.listing),
            quantity: line.item.quantity,
            unitPriceCents: line.item.unitPriceCents,
            lineSubtotalCents: lineResult.lineSubtotalCents,
            thcMgTotal: thcTotal.toString(),
            cbdMgTotal: cbdTotal.toString(),
            weightGramsTotal: weightTotal.toString(),
            cannabisTaxCents: lineResult.cannabisTaxCents,
            salesTaxCents: lineResult.salesTaxCents,
            // Snapshot the package tag sold from, for the Metrc receipt.
            metrcPackageTag: line.listing.metrcPackageTag,
            createdAt: now,
          };
        }),
      );

      await scoped.orderEvents.record({
        orderId: order.id,
        eventType: 'order_placed',
        actorUserId: userId,
        actorRole: 'customer',
        payload: {
          subtotalCents: pricing.totals.subtotalCents,
          totalCents: pricing.totals.totalCents,
          itemCount: orderItems.length,
        },
        occurredAt: now,
      });

      // One row per order (`promo_redemptions_order_uq`), written under the
      // promo row lock taken in resolvePromo, so the caps hold under races.
      if (resolvedPromo !== null) {
        await scoped.promoRedemptions.create({
          promoId: resolvedPromo.promoId,
          userId,
          orderId: order.id,
          amountAppliedCents: pricing.totals.discountCents,
          createdAt: now,
        });
      }

      // Conditional decrement; a null means the FOR UPDATE lock failed to
      // serialize (a Postgres / driver bug), so raise.
      for (const line of hydrated) {
        const decremented = await scoped.listings.decrementInventory(
          line.listing.id,
          line.item.quantity,
        );
        if (decremented === null) {
          throw new RepositoryError(
            `listing ${line.listing.id} inventory decrement failed despite FOR UPDATE lock`,
            { listingId: line.listing.id, quantity: line.item.quantity },
          );
        }
      }

      await scoped.carts.deleteById(cart.id);

      // Step 14.
      const paymentTransactionId = newId();
      if (paymentMethod === null) {
        const payment = await this.recordBypassPayment(scoped, {
          paymentTransactionId,
          orderId: order.id,
          amountCents: pricing.totals.totalCents,
          now,
        });
        await this.recordPlacementLedger(scoped, order, now);
        return { order, orderItems, payment, complianceCheck, paymentMethod: null };
      }
      const payment = await scoped.paymentTransactions.create({
        id: paymentTransactionId,
        orderId: order.id,
        paymentMethodId: paymentMethod.id,
        provider: 'aeropay',
        providerRef: `${CHECKOUT_PENDING_PROVIDER_REF_PREFIX}${paymentTransactionId}`,
        amountCents: pricing.totals.totalCents,
        status: 'initiated',
        initiatedAt: now,
        authorizedAt: null,
        settledAt: null,
        rawResponse: { chargeIdempotencyKey: checkoutChargeIdempotencyKey(order.id) },
        createdAt: now,
        updatedAt: now,
      });
      return { order, orderItems, payment, complianceCheck, paymentMethod };
    });
  }

  /**
   * Phase 2 for the Aeropay path: re-check the order is still payable,
   * charge (no transaction open), then record the outcome in a short
   * transaction. See the file header.
   */
  private async collectAeropayPayment(
    placed: PlacedOrder,
    paymentMethod: LinkedPaymentMethod,
  ): Promise<CheckoutResponse> {
    const order = await this.requirePayableOrder(placed);
    let outcome: ChargeOutcome;
    try {
      outcome = await this.chargeWithOneRetry(order, paymentMethod);
    } catch (err) {
      // Still unknown after a retry under the same key. Fail closed: the
      // order must never be fulfilled unpaid. If Aeropay did create the
      // charge, its webhooks find this row by `order_ref` = order id and the
      // payment is reversed (PaymentMethodsService.reverseOutcomeUnknownCharge).
      this.logger.error(
        `checkout charge outcome unknown for order ${order.id} (payment_tx ${placed.payment.id}); ` +
          'marking payment_failed; a late Aeropay webhook for it is reversed by order_ref',
      );
      const won = await this.failPayment(placed, {
        providerRef: null,
        failureCode: CHECKOUT_OUTCOME_UNKNOWN_CODE,
        failureReason: err instanceof Error ? err.message : 'unknown error',
        rawResponse: { chargeIdempotencyKey: checkoutChargeIdempotencyKey(order.id) },
      });
      if (!won) return this.resolveLostRace(placed, null);
      if (err instanceof DomainError) throw err;
      throw chargeOutcomeUnknownError(order.id, err);
    }

    if (outcome.kind === 'declined') {
      const won = await this.failPayment(placed, {
        providerRef: outcome.payment.id,
        failureCode: `aeropay_${outcome.payment.status}`,
        failureReason: `Aeropay ${outcome.payment.status} the payment`,
        rawResponse: aeropayRawResponse(outcome.payment),
      });
      if (!won) return this.resolveLostRace(placed, null);
      throw new PaymentError(
        'PAYMENT_DECLINED',
        `Aeropay declined the payment (status=${outcome.payment.status})`,
        {
          orderId: order.id,
          paymentMethodId: paymentMethod.id,
          aeropayPaymentId: outcome.payment.id,
          aeropayStatus: outcome.payment.status,
        },
      );
    }

    const payment = await this.recordAcceptedCharge(placed, outcome.payment);
    if (payment === null) return this.resolveLostRace(placed, outcome.payment.id);
    if (outcome.payment.status === 'settled' && payment.status === 'authorized') {
      // Sync settlement is rare. Hand it to the webhook's settlement handler
      // so the settlement ledger is written exactly as for an async settle.
      // A failure here is recoverable: the row stays `authorized` and
      // Aeropay's `payment.settled` webhook retries the same handler.
      try {
        await this.settlement.settleAeropayPayment(outcome.payment.id, new Date());
      } catch (err) {
        this.logger.error(
          `sync settlement of aeropay payment ${outcome.payment.id} (order ${order.id}) failed; ` +
            `the payment.settled webhook will retry: ${err instanceof Error ? err.message : 'unknown error'}`,
        );
      }
    }
    const current =
      (await this.reposFor(this.db).paymentTransactions.findById(payment.id)) ?? payment;
    // Only the request that recorded the charge announces the order.
    this.emitPlaced(order);
    return projectCheckout(order, placed.orderItems, current, placed.complianceCheck);
  }

  /**
   * Re-reads the order right before charging it. A resumed charge can come
   * long after phase 1 (a retry with the same Idempotency-Key after a crash),
   * by which time the order may have been canceled. Such an order is never
   * charged: its pending payment row is failed and the caller gets 409.
   */
  private async requirePayableOrder(placed: PlacedOrder): Promise<Order> {
    const current = await this.reposFor(this.db).orders.findById(placed.order.id);
    if (current === null) {
      throw new RepositoryError(`order ${placed.order.id} vanished before its charge`);
    }
    if (current.status !== 'placed') {
      await this.abandonPendingCharge(placed.payment, current);
      throw new CheckoutOrderNotPayableError(current.id, current.status);
    }
    return current;
  }

  /**
   * Fails a still-pending charge row for an order that can no longer be
   * paid for. First-wins: a row another attempt already resolved is left
   * alone. The order itself is not touched; whatever moved it owns it.
   */
  private async abandonPendingCharge(payment: PaymentTransaction, order: Order): Promise<void> {
    const abandoned = await this.reposFor(this.db).paymentTransactions.completeInitiated(
      payment.id,
      {
        status: 'failed',
        failedAt: new Date(),
        failureCode: ORDER_NOT_PAYABLE_FAILURE_CODE,
        failureReason: `order is ${order.status}; not charged`,
      },
    );
    if (abandoned !== null) {
      this.logger.warn(
        `pending checkout charge payment_tx ${payment.id} abandoned: order ${order.id} is ` +
          `${order.status}; nothing was charged`,
      );
    }
  }

  /**
   * A concurrent attempt for the same order already resolved the payment
   * row. Report what it decided instead of what this attempt saw, and never
   * emit `ORDER_PLACED` (the winner did, if anyone should). If this attempt
   * holds an accepted Aeropay payment but the winner failed the row closed
   * as outcome-unknown, that payment is reversed here.
   */
  private async resolveLostRace(
    placed: PlacedOrder,
    acceptedAeropayPaymentId: string | null,
  ): Promise<CheckoutResponse> {
    const repos = this.reposFor(this.db);
    const [payment, order] = await Promise.all([
      repos.paymentTransactions.findById(placed.payment.id),
      repos.orders.findById(placed.order.id),
    ]);
    if (payment === null || order === null) {
      throw new RepositoryError(
        `order ${placed.order.id} or payment_tx ${placed.payment.id} vanished after a lost race`,
      );
    }
    if (payment.status === 'failed' || payment.status === 'canceled') {
      if (acceptedAeropayPaymentId !== null && isOutcomeUnknownFailure(payment)) {
        try {
          await this.settlement.reverseOutcomeUnknownCharge(acceptedAeropayPaymentId, order.id);
        } catch (err) {
          // Not lost: Aeropay's webhooks for this payment run the same
          // reversal (matched by order_ref) and retry until it succeeds.
          this.logger.error(
            `reversal of aeropay payment ${acceptedAeropayPaymentId} for failed order ${order.id} ` +
              `failed; the payment webhook retries it: ${err instanceof Error ? err.message : 'unknown error'}`,
          );
        }
      }
      throw paymentFailureError(payment, order.id);
    }
    return projectCheckout(order, placed.orderItems, payment, placed.complianceCheck);
  }

  /**
   * One immediate retry under the same idempotency key turns most transient
   * failures into a definite answer (Aeropay returns the original payment if
   * the first call did create it).
   */
  private async chargeWithOneRetry(
    order: Order,
    paymentMethod: LinkedPaymentMethod,
  ): Promise<ChargeOutcome> {
    try {
      return await this.chargeAeropay(order, paymentMethod);
    } catch (err) {
      if (err instanceof DomainError && !(err instanceof ExternalServiceError)) throw err;
      this.logger.warn(
        `aeropay createPayment failed for order ${order.id}; retrying once with the same key`,
      );
      return this.chargeAeropay(order, paymentMethod);
    }
  }

  private async chargeAeropay(
    order: Order,
    paymentMethod: LinkedPaymentMethod,
  ): Promise<ChargeOutcome> {
    let payment: AeropayPayment;
    try {
      payment = await this.aeropay.createPayment({
        bankAccountId: paymentMethod.aeropayPaymentMethodRef,
        amountCents: order.totalCents,
        customerRef: order.userId,
        orderRef: order.id,
        idempotencyKey: checkoutChargeIdempotencyKey(order.id),
      });
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new ExternalServiceError(
        'aeropay',
        'Aeropay createPayment call failed',
        { paymentMethodId: paymentMethod.id, orderId: order.id },
        e,
      );
    }
    if (payment.status === 'failed' || payment.status === 'canceled') {
      return { kind: 'declined', payment };
    }
    if (payment.status === 'refunded') {
      // Refunded on creation is impossible per Aeropay's lifecycle.
      throw new ExternalServiceError(
        'aeropay',
        'Aeropay returned an unexpected `refunded` status on createPayment',
        { paymentMethodId: paymentMethod.id, aeropayPaymentId: payment.id },
      );
    }
    return { kind: 'accepted', payment };
  }

  /**
   * Records an accepted charge: provider ref + status (first-wins), and the
   * placement ledger pair, in one short transaction. A synchronously settled
   * payment is recorded as `authorized` here; the settlement handler then
   * moves it to `settled` together with the settlement ledger. `null` when a
   * concurrent attempt already resolved the row (this one wrote nothing).
   */
  private async recordAcceptedCharge(
    placed: PlacedOrder,
    aeropayPayment: AeropayPayment,
  ): Promise<PaymentTransaction | null> {
    const now = new Date();
    const status: PaymentStatus =
      aeropayPayment.status === 'initiated' ? 'initiated' : 'authorized';
    return this.db.transaction(async (tx) => {
      const scoped = this.reposFor(tx);
      const updated = await scoped.paymentTransactions.completeInitiated(placed.payment.id, {
        status,
        providerRef: aeropayPayment.id,
        ...(status === 'authorized' ? { authorizedAt: now } : {}),
        rawResponse: aeropayRawResponse(aeropayPayment),
      });
      if (updated === null) return null;
      await this.recordPlacementLedger(scoped, placed.order, now);
      return updated;
    });
  }

  /**
   * Declined or unknown charge: mark the payment failed, release the promo
   * redemption, move the order to `payment_failed` through the transition
   * chokepoint and put its stock back, atomically. Phase 1 already
   * decremented the stock, so without the restore every decline would leak
   * it. The restore goes through the one-shot `order_inventory_restorations`
   * ledger shared with the order-events in-transition hook, so the two can
   * never double-restock. First-wins on the payment row: returns `false`
   * (and changes nothing) if a concurrent attempt already resolved it.
   */
  private async failPayment(
    placed: PlacedOrder,
    failure: {
      readonly providerRef: string | null;
      readonly failureCode: string;
      readonly failureReason: string;
      readonly rawResponse: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const now = new Date();
    const result = await this.db.transaction(async (tx) => {
      const scoped = this.reposFor(tx);
      const updated = await scoped.paymentTransactions.completeInitiated(placed.payment.id, {
        status: 'failed',
        ...(failure.providerRef !== null ? { providerRef: failure.providerRef } : {}),
        failedAt: now,
        failureCode: failure.failureCode,
        failureReason: failure.failureReason,
        rawResponse: failure.rawResponse,
      });
      if (updated === null) return { won: false, deferred: null };
      await scoped.promoRedemptions.deleteForOrder(placed.order.id);
      let deferred: OrderTransitionedEvent;
      try {
        ({ deferredEvent: deferred } = await this.orderTransitions.transitionWithinTx(
          {
            orderId: placed.order.id,
            event: 'PAYMENT_FAILED',
            actor: { role: 'system' },
            payload: {
              paymentTransactionId: placed.payment.id,
              failureCode: failure.failureCode,
              source: 'checkout',
            },
          },
          tx,
        ));
      } catch (err) {
        if (
          err instanceof OrderError &&
          (err.code === 'ORDER_INVALID_TRANSITION' || err.code === 'ORDER_TERMINAL_STATE')
        ) {
          // The order moved on in the moments since phase 1. The payment is
          // still recorded as failed; the transition's own savepoint already
          // rolled back, and whatever moved the order owns its stock.
          const current = await scoped.orders.findById(placed.order.id);
          if (current !== null && isFailedTerminalOrderStatus(current.status)) {
            // Canceled / rejected / failed: nothing is owed and nothing ships.
            this.logger.warn(
              `checkout payment failed for order ${placed.order.id} but it could not move to ` +
                `payment_failed (${err.code}); payment_tx ${placed.payment.id} marked failed`,
            );
            return { won: true, deferred: null };
          }
          // The order is live (VENDOR_ACCEPT refuses an unconfirmed charge, so
          // this is a backstop): it would be fulfilled unpaid. Same review
          // flag and ALERT as the webhook's late-failure path.
          await scoped.paymentTransactions.flagForReview(
            placed.payment.id,
            'payment_failed_after_accept',
            now,
          );
          this.logger.error(
            `ALERT payment.failed_after_accept: order ${placed.order.id} is ` +
              `'${current?.status ?? 'missing'}' (${err.code}); payment marked failed and ` +
              `flagged for review. payment_tx=${placed.payment.id}`,
          );
          return { won: true, deferred: null };
        }
        throw err;
      }
      await this.restoreStock(scoped, placed);
      return { won: true, deferred };
    });
    if (result.deferred !== null) this.orderTransitions.emitDeferred(result.deferred);
    return result.won;
  }

  /**
   * Puts a `payment_failed` order's stock back. Listing rows are locked in
   * primary-key order first (the order every multi-listing locker uses), then
   * the shared ledger restores it at most once.
   */
  private async restoreStock(scoped: CheckoutScopedRepos, placed: PlacedOrder): Promise<void> {
    const listingIds = [...new Set(placed.orderItems.map((item) => item.listingId))];
    await scoped.listings.findManyByIdsForUpdate(listingIds);
    await scoped.inventoryRestorations.restoreForOrder(placed.order.id, 'payment_failed');
  }

  /**
   * Replays (or resumes) the checkout an `Idempotency-Key` already produced.
   * The key must be reused for the same checkout: a different cart, address
   * or tip is a client bug and gets 422. A failed checkout replays the same
   * error class it first produced (402 declined, 502 outcome unknown, 409 not
   * payable).
   */
  private async resumeExisting(
    match: CheckoutIdempotencyMatch,
    cartId: string,
    body: CheckoutRequest,
  ): Promise<CheckoutResponse> {
    const { order } = match;
    if (
      match.cartId !== cartId ||
      order.deliveryAddressId !== body.deliveryAddressId ||
      order.driverTipCents !== body.driverTipCents
    ) {
      throw new CheckoutIdempotencyError(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used for a different checkout',
        { orderId: order.id },
      );
    }
    const repos = this.reposFor(this.db);
    const [payments, orderItems] = await Promise.all([
      repos.paymentTransactions.listForOrder(order.id),
      repos.orderItems.listForOrder(order.id),
    ]);
    const payment = payments[0];
    if (payment === undefined) {
      throw new RepositoryError(`order ${order.id} has no payment_transactions row`);
    }
    const parsed = ValidateCartResponseSchema.safeParse(order.complianceCheckPayload);
    if (!parsed.success) {
      throw new RepositoryError(`order ${order.id} compliance snapshot failed to parse`);
    }
    const complianceCheck = parsed.data;

    if (payment.status === 'failed' || payment.status === 'canceled') {
      throw paymentFailureError(payment, order.id);
    }
    if (isChargePending(payment)) {
      // Never resume a charge for an order that is no longer waiting for one.
      if (order.status !== 'placed') {
        await this.abandonPendingCharge(payment, order);
        throw new CheckoutOrderNotPayableError(order.id, order.status);
      }
      const paymentMethod = await this.linkedMethodFor(payment);
      return this.collectAeropayPayment(
        { order, orderItems, payment, complianceCheck, paymentMethod },
        paymentMethod,
      );
    }
    return projectCheckout(order, orderItems, payment, complianceCheck);
  }

  private async linkedMethodFor(payment: PaymentTransaction): Promise<LinkedPaymentMethod> {
    const method =
      payment.paymentMethodId === null
        ? null
        : await this.reposFor(this.db).paymentMethods.findById(payment.paymentMethodId);
    const ref = method?.aeropayPaymentMethodRef ?? null;
    if (method === null || ref === null) {
      throw new RepositoryError(
        `payment_transactions ${payment.id} has no linked payment method to resume the charge`,
      );
    }
    return { ...method, aeropayPaymentMethodRef: ref };
  }

  private emitPlaced(order: Order): void {
    // Post-commit only, and only once the order is payable: the vendor
    // portal's new-order chime must never announce an order that rolled
    // back or whose charge was declined. Portal polling backstops a lost
    // emit within ~15s.
    this.eventEmitter.emit(
      ORDER_PLACED_EVENT,
      new OrderPlacedEvent({
        orderId: order.id,
        customerId: order.userId,
        dispensaryId: order.dispensaryId,
        shortCode: order.shortCode,
        totalCents: order.totalCents,
        status: order.status,
        placedAt: order.placedAt,
      }),
    );
  }

  /**
   * Balanced placement entries: customer DR + aeropay_clearing CR for the
   * order total. `recordTransaction` validates debits = credits.
   */
  private async recordPlacementLedger(
    scoped: CheckoutScopedRepos,
    order: Order,
    now: Date,
  ): Promise<void> {
    await scoped.ledgerEntries.recordTransaction([
      {
        orderId: order.id,
        accountType: 'customer',
        accountRef: order.userId,
        debitCents: order.totalCents,
        creditCents: 0,
        description: `Order ${order.shortCode} placed`,
        occurredAt: now,
        createdAt: now,
      },
      {
        orderId: order.id,
        accountType: 'aeropay_clearing',
        accountRef: null,
        debitCents: 0,
        creditCents: order.totalCents,
        description: `Order ${order.shortCode} clearing`,
        occurredAt: now,
        createdAt: now,
      },
    ]);
  }

  /**
   * Hydrates `(item, listing, product)` triples in three round trips
   * (items already in hand, then listings FOR UPDATE, then products).
   * Dangling references are RepositoryError, not user errors — every
   * cart-add path verifies the listing exists and FK constraints
   * guarantee the product is present.
   */
  private async hydrateLines(
    scoped: CheckoutScopedRepos,
    items: readonly CartItem[],
  ): Promise<readonly HydratedLine[]> {
    const listingIds = items.map((it) => it.listingId);
    const listings = await scoped.listings.findManyByIdsForUpdate(listingIds);
    const listingsById = new Map<string, DispensaryListing>(listings.map((l) => [l.id, l]));
    const productIds = listings.map((l) => l.productId);
    const products = productIds.length === 0 ? [] : await scoped.products.findManyByIds(productIds);
    const productsById = new Map<string, Product>(products.map((p) => [p.id, p]));

    return items.map((item) => {
      const listing = listingsById.get(item.listingId);
      if (listing === undefined) {
        throw new RepositoryError(
          `cart item ${item.id} references missing listing ${item.listingId}`,
        );
      }
      const product = productsById.get(listing.productId);
      if (product === undefined) {
        throw new RepositoryError(
          `listing ${listing.id} references missing product ${listing.productId}`,
        );
      }
      const cartLine: CartLine = {
        id: item.id,
        productType: product.productType,
        quantity: item.quantity,
        weightGramsPerUnit: new Decimal(product.weightGramsPerUnit),
        thcMgPerUnit: new Decimal(product.thcMgPerUnit),
        thcMgPerServing:
          product.thcMgPerServing === null ? null : new Decimal(product.thcMgPerServing),
        servingCount: product.servingCount,
      };
      return { item, listing, product, cartLine };
    });
  }

  /**
   * Resolve the cart's applied promo authoritatively inside the checkout
   * transaction. Returns `null` when no promo is attached. Locks the promo row
   * FOR UPDATE and counts redemptions under that lock so the global cap is
   * enforced without a race between concurrent checkouts of the same code.
   * Any rejection throws a typed `PromoError` that rolls the checkout back.
   */
  private async resolvePromo(
    scoped: CheckoutScopedRepos,
    cart: { readonly promoCodeId: string | null; readonly dispensaryId: string },
    userId: string,
    subtotalCents: number,
    now: Date,
  ): Promise<ResolvedPromo | null> {
    if (cart.promoCodeId === null) return null;

    const promo = await scoped.promoCodes.findByIdForUpdate(cart.promoCodeId);
    if (promo === null) {
      throw promoErrorForReason('inactive', { promoCodeId: cart.promoCodeId });
    }

    const [globalRedemptionCount, userRedemptionCount] = await Promise.all([
      scoped.promoRedemptions.countForPromo(promo.id),
      scoped.promoRedemptions.countForPromoAndUser(promo.id, userId),
    ]);
    const evaluation = evaluatePromo(promoRowToDefinition(promo), {
      subtotalCents,
      // Delivery fees are structurally 0 through checkout today.
      deliveryFeeCents: 0,
      cartDispensaryId: cart.dispensaryId,
      now,
      globalRedemptionCount,
      userRedemptionCount,
    });
    if (!evaluation.ok) {
      throw promoErrorForReason(evaluation.reason, { code: promo.code });
    }
    return {
      promoId: evaluation.promoId,
      discountCents: evaluation.discountCents,
      fundedBy: evaluation.fundedBy,
    };
  }

  private buildEvaluationContext(input: {
    readonly user: User;
    readonly dispensary: {
      readonly id: string;
      readonly licenseExpiresAt: string;
      readonly hoursJson: unknown;
      readonly deliveryPolygon: unknown;
    };
    readonly address: UserAddress;
    readonly lines: readonly CartLine[];
    readonly scheduledFor: Date | null;
    readonly insidePolygon: boolean;
  }): EvaluationContext {
    return {
      user: {
        id: input.user.id,
        // Postgres `date` arrives as `YYYY-MM-DD`; `new Date(...)` parses
        // to midnight UTC of that day.
        dateOfBirth: input.user.dateOfBirth === null ? null : new Date(input.user.dateOfBirth),
        kycVerifiedAt: input.user.kycVerifiedAt,
      },
      dispensary: {
        id: input.dispensary.id,
        licenseExpiresAt: new Date(input.dispensary.licenseExpiresAt),
        // `hours_json` is `jsonb` typed as `unknown` from drizzle. The
        // dispensaries admin DTO enforces well-formedness at write time;
        // a malformed payload fails closed in the engine's hours rule.
        hoursJson: input.dispensary.hoursJson as DispensaryHours,
        // GeoJSON polygon — readonly variant in the repo, structurally
        // identical to the engine's Polygon type.
        deliveryPolygon: input.dispensary.deliveryPolygon as Polygon,
        // Every licensed MN dispensary is in America/Chicago.
        timezone: MN_DEFAULT_TIMEZONE,
      },
      deliveryLocation: {
        latitude: input.address.location.coordinates[1],
        longitude: input.address.location.coordinates[0],
      },
      // PostGIS answer, computed inside this transaction (audit L-17).
      deliveryGeofence: { insidePolygon: input.insidePolygon, source: 'postgis' },
      cart: input.lines,
      ...(input.scheduledFor === null ? {} : { scheduledFor: input.scheduledFor }),
    };
  }

  /**
   * Resolve the funding source for this checkout: the supplied
   * `paymentMethodId` (must belong to the user and not be deleted, else 422)
   * or the user's default (none → 402). Either way the method must be
   * `active` and linked to an Aeropay bank account (else 402).
   */
  private async resolveActiveAeropayMethod(
    scoped: CheckoutScopedRepos,
    userId: string,
    body: CheckoutRequest,
  ): Promise<LinkedPaymentMethod> {
    let method: PaymentMethod | null = null;
    if (body.paymentMethodId !== undefined) {
      const candidate = await scoped.paymentMethods.findById(body.paymentMethodId);
      if (candidate?.userId !== userId || candidate.deletedAt !== null) {
        throw new ValidationError(
          'paymentMethodId references a payment method that does not exist for this user',
          { paymentMethodId: body.paymentMethodId },
        );
      }
      method = candidate;
    } else {
      method = await scoped.paymentMethods.findDefaultForUser(userId);
      if (method === null) {
        throw new PaymentError(
          'PAYMENT_METHOD_INVALID',
          'No default payment method on file; link a bank account before checking out',
          { userId },
        );
      }
    }
    if (method.status !== 'active' || method.aeropayPaymentMethodRef === null) {
      throw new PaymentError(
        'PAYMENT_METHOD_INVALID',
        'Payment method is not linked to an active bank account',
        { paymentMethodId: method.id, status: method.status },
      );
    }
    return { ...method, aeropayPaymentMethodRef: method.aeropayPaymentMethodRef };
  }

  /**
   * Test-only bypass path (env `PAYMENTS_BYPASS_ENABLED`, default OFF).
   * Records a synthetic `provider: 'bypass'` payment marked `authorized`
   * without contacting Aeropay and without requiring a linked bank account.
   * `providerRef` is the payment_transactions id, which satisfies the
   * `(provider, provider_ref)` UNIQUE constraint.
   */
  private async recordBypassPayment(
    scoped: CheckoutScopedRepos,
    input: {
      readonly paymentTransactionId: string;
      readonly orderId: string;
      readonly amountCents: number;
      readonly now: Date;
    },
  ): Promise<PaymentTransaction> {
    return scoped.paymentTransactions.create({
      id: input.paymentTransactionId,
      orderId: input.orderId,
      paymentMethodId: null,
      provider: 'bypass',
      providerRef: input.paymentTransactionId,
      amountCents: input.amountCents,
      status: 'authorized',
      initiatedAt: input.now,
      authorizedAt: input.now,
      settledAt: null,
      rawResponse: {
        bypass: true,
        reason: 'PAYMENTS_BYPASS_ENABLED',
      },
      createdAt: input.now,
      updatedAt: input.now,
    });
  }
}

/**
 * The address must have been geocoded server-side (is_validated) and lie in
 * Minnesota / US. Legacy rows saved before server geocoding fail here until
 * the customer re-saves them (any PATCH re-validates).
 */
function assertDeliverableAddress(address: UserAddress): void {
  if (!address.isValidated) {
    throw new AddressValidationError(
      'ADDRESS_NOT_VALIDATED',
      'This delivery address has not been verified. Edit and save it again before checking out.',
      { deliveryAddressId: address.id },
    );
  }
  if (
    normalizeRegion(address.region) !== SERVED_REGION ||
    address.country.trim().toUpperCase() !== SERVED_COUNTRY
  ) {
    throw new AddressValidationError(
      'ADDRESS_REGION_NOT_SERVED',
      'DankDash only delivers to addresses in Minnesota',
      { deliveryAddressId: address.id },
    );
  }
}

function parseIdempotencyKey(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (!IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw new CheckoutIdempotencyError(
      'IDEMPOTENCY_KEY_INVALID',
      'Idempotency-Key must be 1-255 printable ASCII characters',
    );
  }
  return raw;
}

function isCartNotFound(err: unknown): boolean {
  return err instanceof NotFoundError && err.details['resource'] === 'Cart';
}

function isChargePending(payment: PaymentTransaction): boolean {
  return (
    payment.provider === 'aeropay' &&
    payment.status === 'initiated' &&
    payment.providerRef.startsWith(CHECKOUT_PENDING_PROVIDER_REF_PREFIX)
  );
}

function isOutcomeUnknownFailure(payment: PaymentTransaction): boolean {
  return payment.status === 'failed' && payment.failureCode === CHECKOUT_OUTCOME_UNKNOWN_CODE;
}

/** The 502 an unknown charge outcome produces, first time and on replay. */
function chargeOutcomeUnknownError(orderId: string, cause?: unknown): ExternalServiceError {
  return new ExternalServiceError(
    'aeropay',
    'Aeropay createPayment call failed',
    { orderId },
    cause,
  );
}

/** Maps a failed checkout payment row to the error its checkout produced. */
function paymentFailureError(payment: PaymentTransaction, orderId: string): DomainError {
  if (payment.failureCode === CHECKOUT_OUTCOME_UNKNOWN_CODE) {
    return chargeOutcomeUnknownError(orderId);
  }
  if (payment.failureCode === ORDER_NOT_PAYABLE_FAILURE_CODE) {
    return new CheckoutOrderNotPayableError(orderId, 'not payable');
  }
  return new PaymentError('PAYMENT_DECLINED', 'The payment for this checkout failed', {
    orderId,
  });
}

function aeropayRawResponse(payment: AeropayPayment): Record<string, unknown> {
  return {
    aeropayPaymentId: payment.id,
    aeropayStatus: payment.status,
    bankAccountId: payment.bankAccountId,
  };
}

function projectCheckout(
  order: Order,
  orderItems: readonly OrderItem[],
  payment: PaymentTransaction,
  complianceCheck: CheckoutResponse['complianceCheck'],
): CheckoutResponse {
  return {
    order: projectOrder(order, orderItems),
    paymentIntent: projectPaymentIntent(payment),
    complianceCheck,
  };
}

interface HydratedLine {
  readonly item: CartItem;
  readonly listing: DispensaryListing;
  readonly product: Product;
  readonly cartLine: CartLine;
}

/**
 * Maps `ComplianceEvaluation` (engine output) to the wire/JSONB shape. The
 * persisted JSONB and the HTTP response body share this exact shape so an
 * auditor reading `orders.compliance_check_payload` sees the same field set
 * the client originally received.
 */
function serializeEvaluation(
  evaluation: ComplianceEvaluation,
): CheckoutResponse['complianceCheck'] {
  return {
    passed: evaluation.passed,
    rules: evaluation.rules.map((r) => ({
      rule: r.rule,
      passed: r.passed,
      details: r.details,
    })),
    cartTotals: {
      flowerGrams: evaluation.cartTotals.flowerGrams,
      concentrateGrams: evaluation.cartTotals.concentrateGrams,
      edibleThcMg: evaluation.cartTotals.edibleThcMg,
    },
    limits: {
      flowerGramsMax: evaluation.limits.flowerGramsMax,
      concentrateGramsMax: evaluation.limits.concentrateGramsMax,
      edibleThcMgMax: evaluation.limits.edibleThcMgMax,
    },
    evaluatedAt: evaluation.evaluatedAt,
    evaluationVersion: evaluation.evaluationVersion,
  };
}

/**
 * Snapshots the address row at checkout time. The driver app reads from
 * the snapshot, so a later address edit does not change where this order
 * goes. `deliveryInstructions` from the request overrides the saved note.
 */
function serializeAddress(
  address: UserAddress,
  deliveryInstructions: string | undefined,
): Record<string, unknown> {
  return {
    id: address.id,
    label: address.label,
    line1: address.line1,
    line2: address.line2,
    city: address.city,
    region: address.region,
    postalCode: address.postalCode,
    country: address.country,
    location: address.location,
    deliveryInstructions: deliveryInstructions ?? address.deliveryInstructions,
  };
}

/**
 * Snapshots the product (and its listing-side price/SKU) for the
 * `order_items.product_snapshot` JSONB, so a later product rename cannot
 * change historic receipts.
 */
function serializeProductSnapshot(
  product: Product,
  listing: DispensaryListing,
): Record<string, unknown> {
  return {
    productId: product.id,
    brand: product.brand,
    name: product.name,
    productType: product.productType,
    strainType: product.strainType,
    weightGramsPerUnit: product.weightGramsPerUnit,
    thcMgPerUnit: product.thcMgPerUnit,
    cbdMgPerUnit: product.cbdMgPerUnit,
    thcMgPerServing: product.thcMgPerServing,
    servingCount: product.servingCount,
    listingId: listing.id,
    sku: listing.sku,
    priceCentsAtCheckout: listing.priceCents,
  };
}

function projectOrder(order: Order, items: readonly OrderItem[]): OrderResponse {
  return {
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
}

function projectOrderItem(item: OrderItem): OrderItemResponse {
  // `productSnapshot` was inserted as `Record<string, unknown>`; drizzle
  // round-trips it through JSONB.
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

function projectPaymentIntent(intent: PaymentTransaction): PaymentIntentResponse {
  // `provider` is free-form `text` in the DB, but checkout only ever writes
  // `'aeropay'` or `'bypass'` rows.
  const provider = intent.provider === 'bypass' ? 'bypass' : 'aeropay';
  return {
    id: intent.id,
    orderId: intent.orderId,
    provider,
    providerRef: intent.providerRef,
    status: intent.status,
    amountCents: intent.amountCents,
    // Aeropay's bank-account flow has no client secret; the field stays in
    // the schema (nullable) for a future card-on-file flow.
    clientSecret: null,
  };
}
