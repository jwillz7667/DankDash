/**
 * Data export — GET /v1/me/export (spec §8.2, audit M-19).
 *
 * Assembles the authenticated user's own records into one JSON document.
 * Follows the ScopedReposFactory pattern used by AccountDeletionService: all
 * reads run inside a single REPEATABLE READ, READ ONLY transaction so the
 * export is a consistent snapshot (an order placed mid-export cannot appear
 * in `orders` without its payment rows).
 *
 * What is and is not included is documented on the DTO
 * (dto/data-export.dto.ts) and in docs/runbooks/data-export-request.md.
 *
 * Deleted accounts: the caller is authenticated, and deletion revokes every
 * session, so a deleted user cannot reach this endpoint; a stale token for a
 * deleted row gets 404 like GET /v1/me.
 */
import {
  type AgeVerification,
  type AgeVerificationsRepository,
  type Database,
  type DispensaryStaffRepository,
  type DriversRepository,
  type FavoritesRepository,
  type NotificationPreferencesRepository,
  type Order,
  type OrderDisputesRepository,
  type OrderItemsRepository,
  type OrdersRepository,
  type PaymentMethodsRepository,
  type PaymentTransactionsRepository,
  type PushTokensRepository,
  type SessionsRepository,
  type UserAddressesRepository,
  type UserIdDocumentsRepository,
  type UsersRepository,
} from '@dankdash/db';
import { NotFoundError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import type { DataExportOrder, DataExportResponse } from './dto/data-export.dto.js';

export interface DataExportScopedRepos {
  readonly users: UsersRepository;
  readonly userAddresses: UserAddressesRepository;
  readonly userIdDocuments: UserIdDocumentsRepository;
  readonly sessions: SessionsRepository;
  readonly paymentMethods: PaymentMethodsRepository;
  readonly paymentTransactions: PaymentTransactionsRepository;
  readonly orders: OrdersRepository;
  readonly orderItems: OrderItemsRepository;
  readonly orderDisputes: OrderDisputesRepository;
  readonly ageVerifications: AgeVerificationsRepository;
  readonly favorites: FavoritesRepository;
  readonly pushTokens: PushTokensRepository;
  readonly notificationPreferences: NotificationPreferencesRepository;
  readonly drivers: DriversRepository;
  readonly dispensaryStaff: DispensaryStaffRepository;
}

export type DataExportScopedReposFactory = (db: Database) => DataExportScopedRepos;

/** Orders are paged through the cursored listing to bound each query. */
const ORDER_PAGE = 100;
/** Favorites page size (offset pagination in the repo). */
const FAVORITES_PAGE = 200;
/**
 * Ceiling for the age-verification listing. A customer accrues one per KYC
 * and one per delivered order; far below this for any real account.
 */
const AGE_VERIFICATION_LIMIT = 10_000;

function iso(value: Date): string {
  return value.toISOString();
}

function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

@Injectable()
export class DataExportService {
  constructor(
    private readonly db: Database,
    private readonly reposFor: DataExportScopedReposFactory,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async exportForUser(userId: string): Promise<DataExportResponse> {
    return this.db.transaction(
      async (tx) => {
        const repos = this.reposFor(tx);
        const user = await repos.users.findById(userId);
        if (user?.deletedAt !== null) {
          throw new NotFoundError('User', userId);
        }

        const [
          addresses,
          paymentMethods,
          orders,
          ageVerifications,
          documents,
          sessions,
          favorites,
          pushTokens,
          preferences,
          driver,
          memberships,
        ] = await Promise.all([
          repos.userAddresses.listAllForUser(userId),
          repos.paymentMethods.listAllForUser(userId),
          this.collectOrders(repos, userId),
          repos.ageVerifications.listForUser(userId, AGE_VERIFICATION_LIMIT),
          repos.userIdDocuments.listForUser(userId),
          repos.sessions.listForUser(userId),
          this.collectFavorites(repos, userId),
          repos.pushTokens.listAllForUser(userId),
          repos.notificationPreferences.findByUserId(userId),
          repos.drivers.findByUserId(userId),
          repos.dispensaryStaff.listActiveForUser(userId),
        ]);

        return {
          formatVersion: 1 as const,
          generatedAt: iso(this.clock()),
          profile: {
            id: user.id,
            email: user.email,
            phone: user.phone,
            firstName: user.firstName,
            lastName: user.lastName,
            dateOfBirth: user.dateOfBirth,
            role: user.role,
            status: user.status,
            kycVerifiedAt: isoOrNull(user.kycVerifiedAt),
            kycProvider: user.kycProvider,
            mfaEnabled: user.mfaEnabled,
            lastLoginAt: isoOrNull(user.lastLoginAt),
            createdAt: iso(user.createdAt),
            updatedAt: iso(user.updatedAt),
          },
          addresses: addresses.map((a) => ({
            id: a.id,
            label: a.label,
            line1: a.line1,
            line2: a.line2,
            city: a.city,
            region: a.region,
            postalCode: a.postalCode,
            country: a.country,
            longitude: a.location.coordinates[0],
            latitude: a.location.coordinates[1],
            deliveryInstructions: a.deliveryInstructions,
            isDefault: a.isDefault,
            createdAt: iso(a.createdAt),
            deletedAt: isoOrNull(a.deletedAt),
          })),
          paymentMethods: paymentMethods.map((m) => ({
            id: m.id,
            type: m.type,
            bankName: m.bankName,
            last4: m.last4,
            status: m.status,
            isDefault: m.isDefault,
            createdAt: iso(m.createdAt),
            deletedAt: isoOrNull(m.deletedAt),
          })),
          orders,
          ageVerifications: ageVerifications.map((v: AgeVerification) => ({
            id: v.id,
            context: v.context,
            orderId: v.orderId,
            provider: v.provider,
            providerSessionId: v.providerSessionId,
            passed: v.passed,
            passedAt: isoOrNull(v.passedAt),
            failureReason: v.failureReason,
            documentDateOfBirth: v.documentDobValue,
            createdAt: iso(v.createdAt),
          })),
          identityDocuments: documents.map((d) => ({
            id: d.id,
            type: d.type,
            issuingRegion: d.issuingRegion,
            verified: d.verified,
            verifiedAt: isoOrNull(d.verifiedAt),
            expiresAt: d.expiresAt,
            verificationProvider: d.verificationProvider,
            createdAt: iso(d.createdAt),
          })),
          sessions: sessions.map((s) => ({
            id: s.id,
            createdAt: iso(s.createdAt),
            lastUsedAt: iso(s.lastUsedAt),
            expiresAt: iso(s.expiresAt),
            revokedAt: isoOrNull(s.revokedAt),
            ipAddress: s.ipAddress,
            userAgent: s.userAgent,
          })),
          favorites,
          pushDevices: pushTokens.map((t) => ({
            id: t.id,
            platform: t.platform,
            appVariant: t.appVariant,
            isActive: t.isActive,
            createdAt: iso(t.createdAt),
          })),
          notificationPreferences:
            preferences === null
              ? null
              : {
                  orderUpdatesEnabled: preferences.orderUpdatesEnabled,
                  promotionsEnabled: preferences.promotionsEnabled,
                  pushEnabled: preferences.pushEnabled,
                  smsEnabled: preferences.smsEnabled,
                  emailEnabled: preferences.emailEnabled,
                  updatedAt: iso(preferences.updatedAt),
                },
          driverProfile:
            driver === null
              ? null
              : {
                  id: driver.id,
                  vehicleMake: driver.vehicleMake,
                  vehicleModel: driver.vehicleModel,
                  vehicleYear: driver.vehicleYear,
                  vehiclePlate: driver.vehiclePlate,
                  vehicleColor: driver.vehicleColor,
                  insuranceExpiresAt: driver.insuranceExpiresAt,
                  backgroundCheckPassedAt: driver.backgroundCheckPassedAt,
                  hasPayoutAccount: driver.aeropayAccountRef !== null,
                  totalDeliveries: driver.totalDeliveries,
                  createdAt: iso(driver.createdAt),
                },
          staffMemberships: memberships.map((m) => ({
            dispensaryId: m.dispensaryId,
            role: m.role,
            invitedAt: iso(m.invitedAt),
            acceptedAt: isoOrNull(m.acceptedAt),
          })),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  private async collectOrders(
    repos: DataExportScopedRepos,
    userId: string,
  ): Promise<DataExportOrder[]> {
    const all: Order[] = [];
    let cursor: { placedAt: Date; id: string } | null = null;
    for (;;) {
      const page: readonly Order[] = await repos.orders.listForUserCursored({
        userId,
        limit: ORDER_PAGE,
        statusFilter: 'all',
        cursor,
      });
      const kept = page.slice(0, ORDER_PAGE);
      all.push(...kept);
      const last = kept[kept.length - 1];
      if (page.length <= ORDER_PAGE || last === undefined) break;
      cursor = { placedAt: last.placedAt, id: last.id };
    }

    const out: DataExportOrder[] = [];
    for (const order of all) {
      const [items, payments, dispute] = await Promise.all([
        repos.orderItems.listForOrder(order.id),
        repos.paymentTransactions.listForOrder(order.id),
        repos.orderDisputes.findByOrderId(order.id),
      ]);
      const rated =
        order.ratedAt !== null ||
        order.customerRating !== null ||
        order.customerReview !== null ||
        order.dispensaryRating !== null ||
        order.driverRating !== null;
      out.push({
        id: order.id,
        shortCode: order.shortCode,
        dispensaryId: order.dispensaryId,
        // The driver's identity is the driver's personal data, not the
        // customer's: export the opaque user id only.
        driverUserId: order.driverId,
        status: order.status,
        placedAt: iso(order.placedAt),
        scheduledFor: isoOrNull(order.scheduledFor),
        deliveredAt: isoOrNull(order.deliveredAt),
        canceledAt: isoOrNull(order.canceledAt),
        subtotalCents: order.subtotalCents,
        cannabisTaxCents: order.cannabisTaxCents,
        salesTaxCents: order.salesTaxCents,
        deliveryFeeCents: order.deliveryFeeCents,
        driverTipCents: order.driverTipCents,
        discountCents: order.discountCents,
        totalCents: order.totalCents,
        promoCodeId: order.promoCodeId,
        deliveryAddressSnapshot: order.deliveryAddressSnapshot,
        rating: rated
          ? {
              overall: order.customerRating,
              review: order.customerReview,
              dispensary: order.dispensaryRating,
              driver: order.driverRating,
              ratedAt: isoOrNull(order.ratedAt),
            }
          : null,
        // Only disputes the subject opened are theirs to export.
        dispute:
          dispute?.openedByUserId === userId
            ? {
                id: dispute.id,
                category: dispute.category,
                description: dispute.description,
                status: dispute.status,
                resolutionNote: dispute.resolutionNote,
                createdAt: iso(dispute.createdAt),
                resolvedAt: isoOrNull(dispute.resolvedAt),
              }
            : null,
        items: items.map((item) => ({
          id: item.id,
          listingId: item.listingId,
          productSnapshot: item.productSnapshot,
          quantity: item.quantity,
          unitPriceCents: item.unitPriceCents,
          lineSubtotalCents: item.lineSubtotalCents,
          cannabisTaxCents: item.cannabisTaxCents,
          salesTaxCents: item.salesTaxCents,
        })),
        payments: payments.map((p) => ({
          id: p.id,
          provider: p.provider,
          amountCents: p.amountCents,
          status: p.status,
          initiatedAt: iso(p.initiatedAt),
          settledAt: isoOrNull(p.settledAt),
          failedAt: isoOrNull(p.failedAt),
          canceledAt: isoOrNull(p.canceledAt),
        })),
      });
    }
    return out;
  }

  private async collectFavorites(
    repos: DataExportScopedRepos,
    userId: string,
  ): Promise<DataExportResponse['favorites']> {
    const out: DataExportResponse['favorites'] = [];
    for (let offset = 0; ; offset += FAVORITES_PAGE) {
      const page = await repos.favorites.listForUser(userId, { limit: FAVORITES_PAGE, offset });
      for (const row of page.rows) {
        out.push({
          type: row.favoritableType,
          dispensaryId: row.dispensaryId,
          productId: row.productId,
          createdAt: iso(row.createdAt),
        });
      }
      if (page.rows.length < FAVORITES_PAGE) break;
    }
    return out;
  }
}
