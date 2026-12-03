import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { tsvector } from './custom-types.js';
import { dispensaries } from './dispensaries.js';
import { productType, strainType } from './enums.js';

export const productCategories = pgTable('product_categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  displayName: text('display_name').notNull(),
  parentId: uuid('parent_id').references((): AnyPgColumn => productCategories.id),
  displayOrder: integer('display_order').notNull().default(0),
  iconKey: text('icon_key'),
});

export const products = pgTable(
  'products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => productCategories.id),
    brand: text('brand').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    productType: productType('product_type').notNull(),
    strainType: strainType('strain_type'),
    thcMgPerUnit: numeric('thc_mg_per_unit', { precision: 10, scale: 3 }).notNull(),
    cbdMgPerUnit: numeric('cbd_mg_per_unit', { precision: 10, scale: 3 }).notNull().default('0'),
    weightGramsPerUnit: numeric('weight_grams_per_unit', { precision: 10, scale: 3 })
      .notNull()
      .default('0'),
    servingCount: integer('serving_count'),
    thcMgPerServing: numeric('thc_mg_per_serving', { precision: 10, scale: 3 }),
    imageKeys: text('image_keys')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    searchVector: tsvector('search_vector'),
    effectsTags: text('effects_tags')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    flavorTags: text('flavor_tags')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    isActive: boolean('is_active').notNull().default(true),
    // NULL = the global, admin-curated catalog. Non-NULL = a vendor-authored
    // product owned by that dispensary: only the owner reads/mutates it through
    // the vendor surface, and the public catalog browse filters it out. See
    // migration 0015. ON DELETE RESTRICT — dispensaries are tombstoned, not
    // dropped, so an authored product can never be orphaned.
    createdByDispensaryId: uuid('created_by_dispensary_id').references(() => dispensaries.id, {
      onDelete: 'restrict',
    }),
    // Copy-on-write lineage (migration 0028): the shared catalog product this
    // vendor-owned fork was copied from. Admin takedowns, potency corrections
    // and new COAs on the source cascade to every row that names it here.
    sourceProductId: uuid('source_product_id').references((): AnyPgColumn => products.id, {
      onDelete: 'restrict',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  },
  (table) => [
    check('products_thc_nonnegative', sql`${table.thcMgPerUnit} >= 0`),
    check('products_cbd_nonnegative', sql`${table.cbdMgPerUnit} >= 0`),
    check('products_weight_nonnegative', sql`${table.weightGramsPerUnit} >= 0`),
    check(
      'products_beverage_potency_cap',
      sql`${table.productType} != 'beverage' OR ${table.thcMgPerServing} <= 10`,
    ),
    check(
      'products_beverage_serving_cap',
      sql`${table.productType} != 'beverage' OR ${table.servingCount} <= 2`,
    ),
    // Migration 0027 (audit H-1). Added NOT VALID in SQL — pre-existing rows
    // are unchecked until an operator validates them. Mirrors
    // productPotencyViolations in @dankdash/compliance. Each predicate binds
    // only LIVE rows (active, not soft-deleted) so a legacy bad row can still
    // be retired; reactivating it re-runs the check. The product_type
    // lock-after-sale triggers live in the same migration (raw SQL only).
    check(
      'products_capped_weight_positive',
      sql`${table.isActive} = false OR ${table.deletedAt} IS NOT NULL OR ${table.productType} NOT IN ('flower', 'preroll', 'infused_preroll', 'vape', 'concentrate') OR ${table.weightGramsPerUnit} > 0`,
    ),
    check(
      'products_capped_thc_positive',
      sql`${table.isActive} = false OR ${table.deletedAt} IS NOT NULL OR ${table.productType} NOT IN ('edible', 'tincture', 'beverage') OR ${table.thcMgPerUnit} > 0`,
    ),
    check(
      'products_beverage_unit_thc_consistent',
      sql`${table.isActive} = false OR ${table.deletedAt} IS NOT NULL OR ${table.productType} <> 'beverage' OR (${table.thcMgPerServing} IS NOT NULL AND ${table.servingCount} IS NOT NULL AND ${table.thcMgPerUnit} = ${table.thcMgPerServing} * ${table.servingCount})`,
    ),
    index('products_category_idx')
      .on(table.categoryId)
      .where(sql`${table.isActive} = true`),
    index('products_type_idx')
      .on(table.productType)
      .where(sql`${table.isActive} = true`),
    check(
      'products_fork_owner_ck',
      sql`${table.sourceProductId} IS NULL OR ${table.createdByDispensaryId} IS NOT NULL`,
    ),
    index('products_source_idx')
      .on(table.sourceProductId)
      .where(sql`${table.sourceProductId} IS NOT NULL`),
    // GIN(search_vector) index emitted from raw migration SQL.
  ],
);

export const dispensaryListings = pgTable(
  'dispensary_listings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dispensaryId: uuid('dispensary_id')
      .notNull()
      .references(() => dispensaries.id, { onDelete: 'restrict' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'restrict' }),
    sku: text('sku').notNull(),
    priceCents: integer('price_cents').notNull(),
    compareAtPriceCents: integer('compare_at_price_cents'),
    quantityAvailable: integer('quantity_available').notNull().default(0),
    // Per-listing image override. When non-empty, the public menu renders
    // these R2 object keys instead of the shared `products.image_keys`; an
    // empty array falls back to the canonical product photos. This lets a
    // vendor upload its own shots of the product it carries without mutating
    // the global catalog (which is admin-owned). Keys live under the
    // dispensary's own prefix — see VendorListingUploadsService.
    imageKeys: text('image_keys')
      .array()
      .notNull()
      .default(sql`ARRAY[]::text[]`),
    metrcPackageTag: text('metrc_package_tag'),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true, mode: 'date' }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    // Partial: a deleted (inactive) listing releases its SKU (migration 0028).
    uniqueIndex('dispensary_listings_disp_sku_active_uq')
      .on(table.dispensaryId, table.sku)
      .where(sql`${table.isActive}`),
    check('dispensary_listings_price_positive', sql`${table.priceCents} > 0`),
    check('dispensary_listings_qty_nonnegative', sql`${table.quantityAvailable} >= 0`),
    index('dispensary_listings_dispensary_active_idx')
      .on(table.dispensaryId, table.isActive)
      .where(sql`${table.quantityAvailable} > 0`),
    index('dispensary_listings_product_idx').on(table.productId),
  ],
);

export const productLabResults = pgTable(
  'product_lab_results',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    batchId: text('batch_id').notNull(),
    labName: text('lab_name').notNull(),
    coaDocumentKey: text('coa_document_key'),
    potencyThc: numeric('potency_thc', { precision: 6, scale: 3 }),
    potencyCbd: numeric('potency_cbd', { precision: 6, scale: 3 }),
    contaminantsPassed: boolean('contaminants_passed'),
    testedAt: date('tested_at').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [unique('product_lab_results_product_batch_uq').on(table.productId, table.batchId)],
);

export type ProductCategory = typeof productCategories.$inferSelect;
export type NewProductCategory = typeof productCategories.$inferInsert;
export type Product = typeof products.$inferSelect;
export type NewProduct = typeof products.$inferInsert;
export type DispensaryListing = typeof dispensaryListings.$inferSelect;
export type NewDispensaryListing = typeof dispensaryListings.$inferInsert;
export type ProductLabResult = typeof productLabResults.$inferSelect;
export type NewProductLabResult = typeof productLabResults.$inferInsert;
