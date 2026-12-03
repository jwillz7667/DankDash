/**
 * Shared "can this be sold right now?" gates for the cart and checkout
 * surfaces (audit H-3, M-12).
 *
 * Checkout re-runs every gate inside its transaction, against rows it has
 * just re-read (listings under FOR UPDATE), so a dispensary paused by OCM
 * action, a store that toggled "stop accepting orders", a delisted listing,
 * a recalled or deleted product, or a cannabis SKU with no Metrc package tag
 * cannot be sold even if it was fine when the item went into the cart. The
 * cart surface applies the same dispensary/listing/product gates at create
 * and add time so customers find out early.
 */
import { type Dispensary, type DispensaryListing, type Product } from '@dankdash/db';
import { ComplianceError, DomainError, type ErrorDetails } from '@dankdash/types';

export type OrderingUnavailableCode =
  | 'DISPENSARY_NOT_ACCEPTING_ORDERS'
  | 'LISTING_UNAVAILABLE'
  | 'PRODUCT_UNAVAILABLE';

/**
 * 409: the store, listing or product exists but cannot be ordered right now.
 * The client should refresh the menu / cart.
 */
export class OrderingUnavailableError extends DomainError {
  public readonly code: OrderingUnavailableCode;
  public readonly statusCode = 409;

  constructor(
    code: OrderingUnavailableCode,
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
  }
}

/**
 * Expired carts are dead (audit M-12): 410 Gone, the semantic for "this
 * resource was here and no longer is". The client starts a new cart with
 * `POST /v1/carts`, which replaces the expired row.
 */
export class CartExpiredError extends DomainError {
  public readonly code = 'CART_EXPIRED';
  public readonly statusCode = 410;
  constructor(cartId: string, expiresAt: Date) {
    super(`Cart ${cartId} expired at ${expiresAt.toISOString()}`, {
      cartId,
      expiresAt: expiresAt.toISOString(),
    });
  }
}

type DispensaryAvailability = Pick<Dispensary, 'id' | 'status' | 'deletedAt' | 'isAcceptingOrders'>;

/** Only an `active`, non-deleted dispensary that is accepting orders can sell. */
export function assertDispensaryAcceptingOrders(dispensary: DispensaryAvailability): void {
  if (
    dispensary.status !== 'active' ||
    dispensary.deletedAt !== null ||
    !dispensary.isAcceptingOrders
  ) {
    throw new OrderingUnavailableError(
      'DISPENSARY_NOT_ACCEPTING_ORDERS',
      'This dispensary is not accepting orders right now',
      {
        dispensaryId: dispensary.id,
        status: dispensary.status,
        isAcceptingOrders: dispensary.isAcceptingOrders,
        deleted: dispensary.deletedAt !== null,
      },
    );
  }
}

/** Product types that are not cannabis (no Metrc package). */
const NON_CANNABIS_PRODUCT_TYPES: ReadonlySet<Product['productType']> = new Set(['accessory']);

export function requiresMetrcPackageTag(productType: Product['productType']): boolean {
  return !NON_CANNABIS_PRODUCT_TYPES.has(productType);
}

export interface SellableLine {
  readonly listing: Pick<DispensaryListing, 'id' | 'dispensaryId' | 'isActive' | 'metrcPackageTag'>;
  readonly product: Pick<Product, 'id' | 'isActive' | 'deletedAt' | 'productType'>;
}

/**
 * Every line must be an active listing of `dispensaryId` whose product is
 * active and not deleted (409, all offenders listed at once), and every
 * cannabis line must carry a Metrc package tag (422 compliance: a sale that
 * cannot be reported to the state seed-to-sale system must not happen).
 */
export function assertLinesSellable(dispensaryId: string, lines: readonly SellableLine[]): void {
  const unavailableListings = lines.filter(
    (l) => !l.listing.isActive || l.listing.dispensaryId !== dispensaryId,
  );
  if (unavailableListings.length > 0) {
    throw new OrderingUnavailableError(
      'LISTING_UNAVAILABLE',
      'One or more items are no longer available from this dispensary',
      { listingIds: unavailableListings.map((l) => l.listing.id) },
    );
  }
  const unavailableProducts = lines.filter(
    (l) => !l.product.isActive || l.product.deletedAt !== null,
  );
  if (unavailableProducts.length > 0) {
    throw new OrderingUnavailableError(
      'PRODUCT_UNAVAILABLE',
      'One or more products have been withdrawn from sale',
      {
        listingIds: unavailableProducts.map((l) => l.listing.id),
        productIds: unavailableProducts.map((l) => l.product.id),
      },
    );
  }
  const untagged = lines.filter(
    (l) =>
      requiresMetrcPackageTag(l.product.productType) &&
      (l.listing.metrcPackageTag === null || l.listing.metrcPackageTag.trim().length === 0),
  );
  if (untagged.length > 0) {
    throw new ComplianceError(
      'COMPLIANCE_PRODUCT_INVALID',
      'One or more cannabis items have no Metrc package tag and cannot be sold',
      { reason: 'METRC_PACKAGE_TAG_MISSING', listingIds: untagged.map((l) => l.listing.id) },
    );
  }
}
