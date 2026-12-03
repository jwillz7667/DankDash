/**
 * Unit tests for the combined "create menu item" DTO.
 *
 * The schema nests the reused product create schema under `product` and the
 * listing price/inventory fields under `listing`. These tests pin that:
 *   - a minimal valid body parses and leaves optionals undefined;
 *   - the reused catalog admission rules (beverage caps, positive weight for
 *     capped types) still fire through the nested product schema (proof the
 *     compliance refines are not bypassed by the nesting);
 *   - the listing compareAt > price invariant fires on the listing half;
 *   - `.strict()` rejects unknown fields at both levels, and a stray
 *     `productId` on the listing half (immutable — the product is created here).
 */
import { describe, expect, it } from 'vitest';
import { CreateMenuItemRequestSchema } from './create-menu-item.dto.js';

const CATEGORY_ID = '01935f3d-0000-7000-8000-000000000040';

function makeBody(
  product: Record<string, unknown> = {},
  listing: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    product: {
      categoryId: CATEGORY_ID,
      brand: 'North Star',
      name: 'Pineapple Express 3.5g',
      productType: 'flower',
      thcMgPerUnit: '875.000',
      weightGramsPerUnit: '3.500',
      ...product,
    },
    listing: {
      sku: 'NS-PE-3.5G',
      priceCents: 4500,
      ...listing,
    },
  };
}

describe('CreateMenuItemRequestSchema', () => {
  it('parses a minimal valid body and leaves optionals undefined', () => {
    const parsed = CreateMenuItemRequestSchema.parse(makeBody());

    expect(parsed.product.brand).toBe('North Star');
    expect(parsed.product.categoryId).toBe(CATEGORY_ID);
    expect(parsed.listing.sku).toBe('NS-PE-3.5G');
    expect(parsed.listing.priceCents).toBe(4500);
    expect(parsed.listing.compareAtPriceCents).toBeUndefined();
    expect(parsed.listing.quantityAvailable).toBeUndefined();
  });

  it('accepts the listing optional fields', () => {
    const parsed = CreateMenuItemRequestSchema.parse(
      makeBody({}, { compareAtPriceCents: 5500, quantityAvailable: 12 }),
    );

    expect(parsed.listing.compareAtPriceCents).toBe(5500);
    expect(parsed.listing.quantityAvailable).toBe(12);
  });

  it('enforces the beverage THC-per-serving cap through the nested product schema', () => {
    expect(() =>
      CreateMenuItemRequestSchema.parse(
        makeBody({ productType: 'beverage', thcMgPerServing: '11.000' }),
      ),
    ).toThrow();
  });

  it('enforces the beverage servings-per-container cap through the nested product schema', () => {
    expect(() =>
      CreateMenuItemRequestSchema.parse(makeBody({ productType: 'beverage', servingCount: 3 })),
    ).toThrow();
  });

  it('accepts a compliant beverage', () => {
    const parsed = CreateMenuItemRequestSchema.parse(
      makeBody({
        productType: 'beverage',
        thcMgPerUnit: '20.000',
        thcMgPerServing: '10.000',
        servingCount: 2,
      }),
    );
    expect(parsed.product.productType).toBe('beverage');
  });

  it('rejects a flower menu item without a weight through the nested product schema (H-1)', () => {
    const body = makeBody();
    const product = body['product'] as Record<string, unknown>;
    delete product['weightGramsPerUnit'];
    expect(() => CreateMenuItemRequestSchema.parse(body)).toThrow(/weightGramsPerUnit/);
  });

  it('enforces compareAt > price on the listing half', () => {
    expect(() =>
      CreateMenuItemRequestSchema.parse(
        makeBody({}, { priceCents: 4500, compareAtPriceCents: 4500 }),
      ),
    ).toThrow();
  });

  it('rejects unknown top-level fields', () => {
    expect(() =>
      CreateMenuItemRequestSchema.parse({ ...makeBody(), dispensaryId: CATEGORY_ID }),
    ).toThrow();
  });

  it('rejects a productId smuggled onto the listing half (product is created here)', () => {
    expect(() =>
      CreateMenuItemRequestSchema.parse(makeBody({}, { productId: CATEGORY_ID })),
    ).toThrow();
  });

  it('rejects a priceCents at or below zero', () => {
    expect(() => CreateMenuItemRequestSchema.parse(makeBody({}, { priceCents: 0 }))).toThrow();
  });
});
