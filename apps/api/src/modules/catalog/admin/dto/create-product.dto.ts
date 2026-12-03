/**
 * Admin DTOs for product write paths.
 *
 *   POST  /v1/admin/products      — CreateProductRequest
 *   PATCH /v1/admin/products/:id  — PatchProductRequest
 *
 * The DTO mirrors the public ProductResponse shape on the read side but with
 * the internal columns deliberately absent: `searchVector` is populated by a
 * pg trigger, `createdAt` / `updatedAt` / `deletedAt` are managed columns, and
 * `isActive` is exposed only on patch (new products default to active in the
 * DB; admins toggle it later when retiring a SKU without deletion).
 *
 * Compliance-relevant constraints enforced here so a 422 surfaces before the
 * DB CHECK fires a 500. The rules come from `@dankdash/compliance`
 * (`productPotencyViolations`, via ../../product-admission.ts), the same
 * function the engine's product-provenance rule runs at checkout:
 *
 *   - Capped types must count toward their cap: flower / preroll /
 *     infused_preroll / vape / concentrate need weightGramsPerUnit > 0 (an
 *     omitted weight means the DB default 0, so it is rejected), edible /
 *     tincture / beverage need thcMgPerUnit > 0 (audit H-1).
 *   - Beverages: ≤10 mg THC per serving, ≤2 servings per container, both
 *     declared, and thcMgPerUnit = thcMgPerServing × servingCount (Minn.
 *     Stat. § 342.27, subd. (e)). The caps are MN_BEVERAGE_LIMITS.
 *   - Numeric weights/potencies are decimal strings to preserve precision
 *     end-to-end; comparisons use decimal.js, never parseFloat.
 *
 * Patch is the same field set with every field optional; an empty patch is
 * rejected by the service so the error message can be specific. The schema
 * can only see the fields the patch carries, so it checks just the beverage
 * caps it can decide on its own; the services re-run the full admission
 * rules on the merged (persisted + patch) product.
 */
import { MN_BEVERAGE_LIMITS } from '@dankdash/compliance';
import { Decimal } from 'decimal.js';
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { PRODUCT_DECIMAL_STRING, ProductTypeSchema, StrainTypeSchema } from '../../dto/index.js';
import { refineProductAdmission } from '../../product-admission.js';

const BEVERAGE_MAX_MG_PER_SERVING = MN_BEVERAGE_LIMITS.thcMgPerServingMax;
const BEVERAGE_MAX_SERVINGS = MN_BEVERAGE_LIMITS.servingsPerContainerMax;

const ImageKeys = z.array(z.string().min(1).max(500)).max(20);
const Tags = z.array(z.string().min(1).max(64)).max(20);

const ProductFields = {
  categoryId: z.string().uuid(),
  brand: z.string().min(1).max(120),
  name: z.string().min(1).max(200),
  description: z.string().max(4000).nullable().optional(),
  productType: ProductTypeSchema,
  strainType: StrainTypeSchema.nullable().optional(),
  thcMgPerUnit: PRODUCT_DECIMAL_STRING,
  cbdMgPerUnit: PRODUCT_DECIMAL_STRING.optional(),
  weightGramsPerUnit: PRODUCT_DECIMAL_STRING.optional(),
  servingCount: z.number().int().min(1).max(1000).nullable().optional(),
  thcMgPerServing: PRODUCT_DECIMAL_STRING.nullable().optional(),
  imageKeys: ImageKeys.optional(),
  effectsTags: Tags.optional(),
  flavorTags: Tags.optional(),
} as const;

/**
 * Patch-only beverage cap refines: true on non-beverages and on missing fields
 * (the service cross-checks a partial patch against the persisted row).
 */
function beveragePotencyOk(input: {
  readonly productType?: string | undefined;
  readonly thcMgPerServing?: string | null | undefined;
}): boolean {
  if (input.productType !== 'beverage') return true;
  if (input.thcMgPerServing === null || input.thcMgPerServing === undefined) return true;
  // A malformed value already carries its own field issue.
  if (!PRODUCT_DECIMAL_STRING.safeParse(input.thcMgPerServing).success) return true;
  return new Decimal(input.thcMgPerServing).lessThanOrEqualTo(BEVERAGE_MAX_MG_PER_SERVING);
}

function beverageServingsOk(input: {
  readonly productType?: string | undefined;
  readonly servingCount?: number | null | undefined;
}): boolean {
  if (input.productType !== 'beverage') return true;
  if (input.servingCount === null || input.servingCount === undefined) return true;
  return input.servingCount <= BEVERAGE_MAX_SERVINGS;
}

export const CreateProductRequestSchema = z
  .object(ProductFields)
  .strict()
  .superRefine((body, ctx) => {
    // Zod still runs object refinements after non-fatal field issues (a bad
    // regex or enum). Those fields already carry their own issue; only run
    // the admission rules on input that is well-formed.
    const wellFormed =
      ProductTypeSchema.safeParse(body.productType).success &&
      PRODUCT_DECIMAL_STRING.safeParse(body.thcMgPerUnit).success &&
      (body.weightGramsPerUnit === undefined ||
        PRODUCT_DECIMAL_STRING.safeParse(body.weightGramsPerUnit).success) &&
      (body.thcMgPerServing === undefined ||
        body.thcMgPerServing === null ||
        PRODUCT_DECIMAL_STRING.safeParse(body.thcMgPerServing).success);
    if (!wellFormed) return;
    refineProductAdmission(
      {
        productType: body.productType,
        weightGramsPerUnit: body.weightGramsPerUnit,
        thcMgPerUnit: body.thcMgPerUnit,
        thcMgPerServing: body.thcMgPerServing ?? null,
        servingCount: body.servingCount ?? null,
      },
      ctx,
    );
  });

export type CreateProductRequest = z.infer<typeof CreateProductRequestSchema>;

export class CreateProductRequestDto extends createZodDto(CreateProductRequestSchema) {}

/**
 * Patch mirrors create with every field optional plus `isActive` for SKU
 * retirement. `productType` is accepted, but the services reject a change on
 * a product that has already been sold (409 PRODUCT_TYPE_LOCKED): flipping a
 * sold flower SKU to an exempt type would let the same Metrc package sell
 * outside its cap.
 */
export const PatchProductRequestSchema = z
  .object({
    categoryId: ProductFields.categoryId.optional(),
    brand: ProductFields.brand.optional(),
    name: ProductFields.name.optional(),
    description: ProductFields.description,
    productType: ProductFields.productType.optional(),
    strainType: ProductFields.strainType,
    thcMgPerUnit: ProductFields.thcMgPerUnit.optional(),
    cbdMgPerUnit: ProductFields.cbdMgPerUnit,
    weightGramsPerUnit: ProductFields.weightGramsPerUnit,
    servingCount: ProductFields.servingCount,
    thcMgPerServing: ProductFields.thcMgPerServing,
    imageKeys: ProductFields.imageKeys,
    effectsTags: ProductFields.effectsTags,
    flavorTags: ProductFields.flavorTags,
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(beveragePotencyOk, {
    message: `Beverages cannot exceed ${BEVERAGE_MAX_MG_PER_SERVING.toString()}mg THC per serving`,
    path: ['thcMgPerServing'],
  })
  .refine(beverageServingsOk, {
    message: `Beverages cannot exceed ${BEVERAGE_MAX_SERVINGS.toString()} servings per container`,
    path: ['servingCount'],
  });

export type PatchProductRequest = z.infer<typeof PatchProductRequestSchema>;

export class PatchProductRequestDto extends createZodDto(PatchProductRequestSchema) {}
