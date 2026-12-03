/**
 * GET /v1/me/export DTO (spec §8.2, audit M-19).
 *
 * A machine-readable copy of the personal data DankDash holds about the
 * authenticated user, assembled synchronously from the user's own rows.
 *
 * Inclusion rules:
 *   - The subject's own data is included in full, Restricted values
 *     decrypted (DOB) — it is the subject's data and the response is
 *     `Cache-Control: no-store`.
 *   - Third parties' personal data is excluded: orders carry the driver's
 *     user id only, never the driver's name.
 *   - Internal security material is excluded: password hash, MFA secret,
 *     refresh-token hashes, document-number hashes, and the Aeropay processor
 *     reference (an internal handle to a bank link Aeropay holds; bank name
 *     and last4 are included). Scan image object keys are excluded — the
 *     images are held by Veriff/Persona; provider session ids are included
 *     so the subject can pursue the provider's own access process.
 */
import { z } from 'zod';

const isoDateTime = z.string().datetime({ offset: true });
const nullableIsoDateTime = isoDateTime.nullable();

export const DataExportProfileSchema = z
  .object({
    id: z.string().uuid(),
    email: z.string(),
    phone: z.string().nullable(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
    dateOfBirth: z.string().nullable(),
    role: z.string(),
    status: z.string(),
    kycVerifiedAt: nullableIsoDateTime,
    kycProvider: z.string().nullable(),
    mfaEnabled: z.boolean(),
    lastLoginAt: nullableIsoDateTime,
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();

export const DataExportAddressSchema = z
  .object({
    id: z.string().uuid(),
    label: z.string().nullable(),
    line1: z.string(),
    line2: z.string().nullable(),
    city: z.string(),
    region: z.string(),
    postalCode: z.string(),
    country: z.string(),
    latitude: z.number(),
    longitude: z.number(),
    deliveryInstructions: z.string().nullable(),
    isDefault: z.boolean(),
    createdAt: isoDateTime,
    deletedAt: nullableIsoDateTime,
  })
  .strict();

export const DataExportPaymentMethodSchema = z
  .object({
    id: z.string().uuid(),
    type: z.string(),
    bankName: z.string().nullable(),
    last4: z.string().nullable(),
    status: z.string(),
    isDefault: z.boolean(),
    createdAt: isoDateTime,
    deletedAt: nullableIsoDateTime,
  })
  .strict();

export const DataExportOrderItemSchema = z
  .object({
    id: z.string().uuid(),
    listingId: z.string().uuid(),
    productSnapshot: z.unknown(),
    quantity: z.number().int(),
    unitPriceCents: z.number().int(),
    lineSubtotalCents: z.number().int(),
    cannabisTaxCents: z.number().int(),
    salesTaxCents: z.number().int(),
  })
  .strict();

export const DataExportPaymentSchema = z
  .object({
    id: z.string().uuid(),
    provider: z.string(),
    amountCents: z.number().int(),
    status: z.string(),
    initiatedAt: isoDateTime,
    settledAt: nullableIsoDateTime,
    failedAt: nullableIsoDateTime,
    canceledAt: nullableIsoDateTime,
  })
  .strict();

/** A dispute the subject opened on one of their own orders. */
export const DataExportDisputeSchema = z
  .object({
    id: z.string().uuid(),
    category: z.string(),
    description: z.string(),
    status: z.string(),
    resolutionNote: z.string().nullable(),
    createdAt: isoDateTime,
    resolvedAt: nullableIsoDateTime,
  })
  .strict();

/** Ratings and review text the subject left on an order (all customer-authored). */
export const DataExportOrderRatingSchema = z
  .object({
    overall: z.number().int().nullable(),
    review: z.string().nullable(),
    dispensary: z.number().int().nullable(),
    driver: z.number().int().nullable(),
    ratedAt: nullableIsoDateTime,
  })
  .strict();

export const DataExportOrderSchema = z
  .object({
    id: z.string().uuid(),
    shortCode: z.string(),
    dispensaryId: z.string().uuid(),
    driverUserId: z.string().uuid().nullable(),
    status: z.string(),
    placedAt: isoDateTime,
    scheduledFor: nullableIsoDateTime,
    deliveredAt: nullableIsoDateTime,
    canceledAt: nullableIsoDateTime,
    subtotalCents: z.number().int(),
    cannabisTaxCents: z.number().int(),
    salesTaxCents: z.number().int(),
    deliveryFeeCents: z.number().int(),
    driverTipCents: z.number().int(),
    discountCents: z.number().int(),
    totalCents: z.number().int(),
    /** Applied promo (the redemption); `discountCents` is the amount applied. */
    promoCodeId: z.string().uuid().nullable(),
    deliveryAddressSnapshot: z.unknown(),
    /** Null when the order was never rated. */
    rating: DataExportOrderRatingSchema.nullable(),
    /** Null unless the subject opened a dispute on this order. */
    dispute: DataExportDisputeSchema.nullable(),
    items: z.array(DataExportOrderItemSchema),
    payments: z.array(DataExportPaymentSchema),
  })
  .strict();

export const DataExportAgeVerificationSchema = z
  .object({
    id: z.string().uuid(),
    context: z.string(),
    orderId: z.string().uuid().nullable(),
    provider: z.string(),
    providerSessionId: z.string(),
    passed: z.boolean(),
    passedAt: nullableIsoDateTime,
    failureReason: z.string().nullable(),
    documentDateOfBirth: z.string().nullable(),
    createdAt: isoDateTime,
  })
  .strict();

export const DataExportIdentityDocumentSchema = z
  .object({
    id: z.string().uuid(),
    type: z.string(),
    issuingRegion: z.string().nullable(),
    verified: z.boolean(),
    verifiedAt: nullableIsoDateTime,
    expiresAt: z.string().nullable(),
    verificationProvider: z.string().nullable(),
    createdAt: isoDateTime,
  })
  .strict();

export const DataExportSessionSchema = z
  .object({
    id: z.string().uuid(),
    createdAt: isoDateTime,
    lastUsedAt: isoDateTime,
    expiresAt: isoDateTime,
    revokedAt: nullableIsoDateTime,
    ipAddress: z.string().nullable(),
    userAgent: z.string().nullable(),
  })
  .strict();

export const DataExportFavoriteSchema = z
  .object({
    type: z.string(),
    dispensaryId: z.string().uuid().nullable(),
    productId: z.string().uuid().nullable(),
    createdAt: isoDateTime,
  })
  .strict();

export const DataExportPushDeviceSchema = z
  .object({
    id: z.string().uuid(),
    platform: z.string(),
    appVariant: z.string(),
    isActive: z.boolean(),
    createdAt: isoDateTime,
  })
  .strict();

export const DataExportNotificationPreferencesSchema = z
  .object({
    orderUpdatesEnabled: z.boolean(),
    promotionsEnabled: z.boolean(),
    pushEnabled: z.boolean(),
    smsEnabled: z.boolean(),
    emailEnabled: z.boolean(),
    updatedAt: isoDateTime,
  })
  .strict();

export const DataExportDriverProfileSchema = z
  .object({
    id: z.string().uuid(),
    vehicleMake: z.string().nullable(),
    vehicleModel: z.string().nullable(),
    vehicleYear: z.number().int().nullable(),
    vehiclePlate: z.string().nullable(),
    vehicleColor: z.string().nullable(),
    insuranceExpiresAt: z.string().nullable(),
    backgroundCheckPassedAt: z.string().nullable(),
    hasPayoutAccount: z.boolean(),
    totalDeliveries: z.number().int(),
    createdAt: isoDateTime,
  })
  .strict();

export const DataExportStaffMembershipSchema = z
  .object({
    dispensaryId: z.string().uuid(),
    role: z.string(),
    invitedAt: isoDateTime,
    acceptedAt: nullableIsoDateTime,
  })
  .strict();

export const DataExportResponseSchema = z
  .object({
    formatVersion: z.literal(1),
    generatedAt: isoDateTime,
    profile: DataExportProfileSchema,
    addresses: z.array(DataExportAddressSchema),
    paymentMethods: z.array(DataExportPaymentMethodSchema),
    orders: z.array(DataExportOrderSchema),
    ageVerifications: z.array(DataExportAgeVerificationSchema),
    identityDocuments: z.array(DataExportIdentityDocumentSchema),
    sessions: z.array(DataExportSessionSchema),
    favorites: z.array(DataExportFavoriteSchema),
    pushDevices: z.array(DataExportPushDeviceSchema),
    notificationPreferences: DataExportNotificationPreferencesSchema.nullable(),
    driverProfile: DataExportDriverProfileSchema.nullable(),
    staffMemberships: z.array(DataExportStaffMembershipSchema),
  })
  .strict();

export type DataExportResponse = z.infer<typeof DataExportResponseSchema>;
export type DataExportOrder = z.infer<typeof DataExportOrderSchema>;
