/**
 * Zod schemas for server-action inputs (L-8).
 *
 * Server actions are public HTTP endpoints: any browser holding the session
 * cookie can call them with arbitrary arguments, regardless of what the UI
 * would send. Each action parses its arguments here before touching the
 * API. The schemas check shape, types and coarse bounds and are `.strict()`
 * so an extra key (e.g. a smuggled `dispensaryId`) is rejected rather than
 * forwarded. Business rules (compliance limits, price floors, ownership)
 * stay authoritative in the API, which re-validates everything.
 *
 * Each schema is annotated with the TypeScript input type it guards, so a
 * drift between the hand-mirrored API types and the schema is a type error.
 */
import { z } from 'zod';
import {
  MAX_UPLOADABLE_IMAGE_BYTES,
  UPLOADABLE_IMAGE_TYPES,
  type UploadableImageType,
} from '../api/image-uploads.js';
import { type ResolveDisputeInput } from '../api/vendor-disputes.js';
import { type CreateMenuItemInput, type PatchVendorListingInput } from '../api/vendor-listings.js';
import { VENDOR_CANCEL_REASON_MAX } from '../api/vendor-orders.js';
import {
  type CreateVendorProductInput,
  type PatchVendorProductInput,
} from '../api/vendor-products.js';
import {
  type CreateVendorPromotionInput,
  type PatchVendorPromotionInput,
} from '../api/vendor-promotions.js';
import { type PatchVendorSettingsInput } from '../api/vendor-settings.js';
import { type InviteStaffInput, type PatchStaffInput } from '../api/vendor-staff.js';

const MAX_CENTS = 100_000_000; // $1M: far above any real price, below integer overflow.

export const IdSchema = z.string().uuid();

const Cents = z.number().int().min(0).max(MAX_CENTS);
const Count = z.number().int().min(0).max(1_000_000);
/** Decimal strings (THC mg, grams): weights never travel as JS numbers. */
const DecimalString = z.string().regex(/^\d{1,7}(\.\d{1,4})?$/u);
const ImageKey = z.string().min(1).max(512);
const ImageKeys = z.array(ImageKey).max(20);
const Tag = z.string().trim().min(1).max(100);

export const ReasonSchema = z.string().trim().min(1).max(500);

/** Vendor cancel reason for an accepted order: required, 1–280 chars. */
export const CancelReasonSchema = z.string().trim().min(1).max(VENDOR_CANCEL_REASON_MAX);

export const ImageContentTypeSchema: z.ZodType<UploadableImageType> =
  z.enum(UPLOADABLE_IMAGE_TYPES);

/** Exact byte size of the image about to be uploaded (`file.size`). */
export const ImageContentLengthSchema = z.number().int().positive().max(MAX_UPLOADABLE_IMAGE_BYTES);

const StaffRoleSchema = z.enum(['budtender', 'manager', 'owner']);

export const InviteStaffInputSchema: z.ZodType<InviteStaffInput> = z
  .object({ email: z.string().trim().toLowerCase().email().max(254), role: StaffRoleSchema })
  .strict();

export const PatchStaffInputSchema: z.ZodType<PatchStaffInput> = z
  .object({ role: StaffRoleSchema })
  .strict();

export const PatchVendorListingInputSchema: z.ZodType<PatchVendorListingInput> = z
  .object({
    sku: z.string().trim().min(1).max(120).optional(),
    priceCents: Cents.optional(),
    compareAtPriceCents: Cents.nullable().optional(),
    quantityAvailable: Count.optional(),
    imageKeys: ImageKeys.optional(),
    metrcPackageTag: z.string().trim().min(1).max(64).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const ProductTypeSchema = z.enum([
  'flower',
  'preroll',
  'infused_preroll',
  'vape',
  'edible',
  'beverage',
  'concentrate',
  'tincture',
  'topical',
  'accessory',
  'seed',
  'clone',
]);
const StrainTypeSchema = z.enum(['indica', 'sativa', 'hybrid', 'cbd', 'balanced']);

const ProductFields = {
  categoryId: IdSchema,
  brand: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(300),
  description: z.string().max(10_000).nullable().optional(),
  productType: ProductTypeSchema,
  strainType: StrainTypeSchema.nullable().optional(),
  thcMgPerUnit: DecimalString,
  cbdMgPerUnit: DecimalString.optional(),
  weightGramsPerUnit: DecimalString.optional(),
  servingCount: z.number().int().min(1).max(1000).nullable().optional(),
  thcMgPerServing: DecimalString.nullable().optional(),
  imageKeys: ImageKeys.optional(),
  effectsTags: z.array(Tag).max(20).optional(),
  flavorTags: z.array(Tag).max(20).optional(),
};

export const CreateVendorProductInputSchema: z.ZodType<CreateVendorProductInput> = z
  .object(ProductFields)
  .strict();

export const PatchVendorProductInputSchema: z.ZodType<PatchVendorProductInput> = z
  .object({ ...ProductFields, isActive: z.boolean() })
  .partial()
  .strict();

export const CreateMenuItemInputSchema: z.ZodType<CreateMenuItemInput> = z
  .object({
    product: z.object(ProductFields).strict(),
    listing: z
      .object({
        sku: z.string().trim().min(1).max(120),
        priceCents: Cents,
        compareAtPriceCents: Cents.nullable().optional(),
        quantityAvailable: Count.optional(),
        metrcPackageTag: z.string().trim().min(1).max(64).nullable().optional(),
      })
      .strict(),
  })
  .strict();

const IsoDateTime = z.string().datetime({ offset: true });

export const CreateVendorPromotionInputSchema: z.ZodType<CreateVendorPromotionInput> = z
  .object({
    code: z.string().trim().min(1).max(64),
    type: z.enum(['percent', 'fixed_amount', 'free_delivery']),
    value: z.number().int().min(0).max(MAX_CENTS),
    minSubtotalCents: Cents.optional(),
    maxDiscountCents: Cents.nullable().optional(),
    startsAt: IsoDateTime,
    endsAt: IsoDateTime.nullable().optional(),
    maxRedemptions: z.number().int().min(1).max(1_000_000).nullable().optional(),
    maxRedemptionsPerUser: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

export const PatchVendorPromotionInputSchema: z.ZodType<PatchVendorPromotionInput> = z
  .object({ active: z.boolean().optional() })
  .strict();

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u);
const DayHoursSchema = z.object({ open: HHMM, close: HHMM }).strict().nullable();

export const PatchVendorSettingsInputSchema: z.ZodType<PatchVendorSettingsInput> = z
  .object({
    hours: z
      .object({
        mon: DayHoursSchema,
        tue: DayHoursSchema,
        wed: DayHoursSchema,
        thu: DayHoursSchema,
        fri: DayHoursSchema,
        sat: DayHoursSchema,
        sun: DayHoursSchema,
      })
      .strict()
      .optional(),
    phone: z.string().trim().min(7).max(32).nullable().optional(),
    email: z.string().trim().email().max(254).nullable().optional(),
    logoImageKey: ImageKey.nullable().optional(),
    heroImageKey: ImageKey.nullable().optional(),
    brandColorHex: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/u)
      .nullable()
      .optional(),
    isAcceptingOrders: z.boolean().optional(),
  })
  .strict();

export const ResolveDisputeInputSchema: z.ZodType<ResolveDisputeInput> = z
  .object({
    resolution: z.enum(['refund', 'no_action']),
    resolutionNote: z.string().trim().max(2000).optional(),
    refundAmountCents: Cents.optional(),
  })
  .strict();
