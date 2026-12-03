import { RepositoryError } from '@dankdash/types';
import { and, asc, desc, eq, exists, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import {
  dispensaryListings,
  productCategories,
  productLabResults,
  products,
  type DispensaryListing,
  type NewDispensaryListing,
  type NewProduct,
  type NewProductCategory,
  type NewProductLabResult,
  type Product,
  type ProductCategory,
  type ProductLabResult,
} from '../schema/catalog.js';
import { dispensaries } from '../schema/dispensaries.js';
import { BaseRepository, newId } from './base.js';
import type { StrainType } from '../schema/enums.js';

export class ProductCategoriesRepository extends BaseRepository {
  async findById(id: string): Promise<ProductCategory | null> {
    const [row] = await this.db
      .select()
      .from(productCategories)
      .where(eq(productCategories.id, id))
      .limit(1);
    return row ?? null;
  }

  async findBySlug(slug: string): Promise<ProductCategory | null> {
    const [row] = await this.db
      .select()
      .from(productCategories)
      .where(eq(productCategories.slug, slug))
      .limit(1);
    return row ?? null;
  }

  async listAll(): Promise<readonly ProductCategory[]> {
    return this.db.select().from(productCategories).orderBy(productCategories.displayOrder);
  }

  async create(
    input: Omit<NewProductCategory, 'id'> & { readonly id?: string },
  ): Promise<ProductCategory> {
    const [row] = await this.db
      .insert(productCategories)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('product_categories insert returned no row');
    return row;
  }
}

export class ProductsRepository extends BaseRepository {
  async findById(id: string): Promise<Product | null> {
    const [row] = await this.db.select().from(products).where(eq(products.id, id)).limit(1);
    return row ?? null;
  }

  /**
   * Bulk lookup by id. The cart and checkout services hydrate every cart
   * line into a compliance CartLine and need productType / thcMgPerUnit /
   * weightGramsPerUnit / thcMgPerServing / servingCount — all fields the
   * dispensary_listings row does not carry — so this fetches them in one
   * round trip rather than N findById calls.
   */
  async findManyByIds(ids: readonly string[]): Promise<readonly Product[]> {
    if (ids.length === 0) return [];
    return this.db.select().from(products).where(inArray(products.id, ids));
  }

  async listByCategory(categoryId: string): Promise<readonly Product[]> {
    return this.db
      .select()
      .from(products)
      .where(
        and(
          eq(products.categoryId, categoryId),
          eq(products.isActive, true),
          isNull(products.deletedAt),
          this.globalVisibilityFilter(),
        ),
      );
  }

  /**
   * Plain-language search over the `search_vector` GIN index. Uses websearch
   * grammar so callers can pass user-typed queries directly.
   */
  async search(query: string): Promise<readonly Product[]> {
    return this.db
      .select()
      .from(products)
      .where(
        and(
          eq(products.isActive, true),
          isNull(products.deletedAt),
          this.globalVisibilityFilter(),
          sql`${products.searchVector} @@ websearch_to_tsquery('english', ${query})`,
        ),
      )
      .orderBy(
        sql`ts_rank(${products.searchVector}, websearch_to_tsquery('english', ${query})) DESC`,
      )
      .limit(50);
  }

  /**
   * Faceted catalog search. Composes the same active/non-deleted filter
   * every public read uses with optional refinements:
   *
   *   - `query`         — websearch_to_tsquery against `search_vector`;
   *                       relevance-ranked when present, brand+name ordered
   *                       when absent so the endpoint still behaves like a
   *                       browse surface for unfiltered calls.
   *   - `categoryId`    — exact category match.
   *   - `strainType`    — exact strain-type enum match.
   *   - `dispensaryId`  — narrows to products carried by the named store
   *                       via a correlated EXISTS against `dispensary_listings`
   *                       (active + in-stock listings only). EXISTS keeps the
   *                       outer row set deduplicated even when a dispensary
   *                       has multiple listings for the same SKU history.
   *
   * The dispensary filter intentionally does not require the dispensary
   * itself to be active — admins listing products by store SKU expect the
   * same result regardless of operational status. Public callers funnel
   * through a service that gates on dispensary state before invoking this.
   *
   * Pagination is a simple offset/limit. The Phase 4.2 endpoint exposes
   * a max page size of 50 to bound the rank computation cost; an explicit
   * cursor design lands when listings cross the 10k-row mark per category
   * (tracked in Phase 4 follow-ups).
   */
  async searchWithFilters(input: {
    readonly query?: string | undefined;
    readonly categoryId?: string | undefined;
    readonly strainType?: StrainType | undefined;
    readonly dispensaryId?: string | undefined;
    readonly limit: number;
    readonly offset: number;
  }): Promise<{
    readonly results: readonly Product[];
    readonly total: number;
    readonly categoryFacets: readonly { readonly categoryId: string; readonly count: number }[];
    readonly strainTypeFacets: readonly {
      readonly strainType: StrainType;
      readonly count: number;
    }[];
  }> {
    const filters = this.buildSearchFilters(input);
    const whereClause = and(...filters);

    const orderBy: SQL =
      input.query === undefined
        ? sql`${products.brand}, ${products.name}`
        : sql`ts_rank(${products.searchVector}, websearch_to_tsquery('english', ${input.query})) DESC, ${products.id}`;

    const [rows, totalRows, categoryRows, strainRows] = await Promise.all([
      this.db
        .select()
        .from(products)
        .where(whereClause)
        .orderBy(orderBy)
        .limit(input.limit)
        .offset(input.offset),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(whereClause),
      this.db
        .select({
          categoryId: products.categoryId,
          count: sql<number>`count(*)::int`,
        })
        .from(products)
        .where(whereClause)
        .groupBy(products.categoryId),
      this.db
        .select({
          strainType: products.strainType,
          count: sql<number>`count(*)::int`,
        })
        .from(products)
        .where(and(whereClause, sql`${products.strainType} IS NOT NULL`))
        .groupBy(products.strainType),
    ]);

    return {
      results: rows,
      total: totalRows[0]?.count ?? 0,
      categoryFacets: categoryRows.map((r) => ({ categoryId: r.categoryId, count: r.count })),
      // strainType comes back as `StrainType | null`; the WHERE above filters
      // out nulls so the narrow is safe — assert it to keep the public type
      // strict.
      strainTypeFacets: strainRows
        .filter((r): r is { strainType: StrainType; count: number } => r.strainType !== null)
        .map((r) => ({ strainType: r.strainType, count: r.count })),
    };
  }

  /**
   * Dispensary-agnostic (global) catalog visibility. A product surfaces in the
   * consumer-facing global browse/search when it is either:
   *   - a shared admin-catalog product (`created_by_dispensary_id IS NULL`), or
   *   - a vendor-owned product that is actually buyable: at least one active,
   *     in-stock listing at an active, non-deleted dispensary.
   *
   * Copy-on-write forking (migration 0015 + `forkSharedProductForDispensary`)
   * turns the products shoppers actually buy into vendor-owned rows, so those
   * must be reachable from the dispensary-agnostic consumer search — but only
   * while a live listing backs them, so an orphaned fork (no listing, e.g. a
   * lost concurrent-fork copy) never pollutes search. Shared products stay
   * unconditionally visible: they are the canonical catalog, and the
   * product→listing resolution endpoint already handles "no store carries it
   * right now" with an empty page rather than a 404 — so gating shared products
   * on stock would needlessly empty the consumer search at low-inventory times.
   *
   * Index-friendly: the correlated EXISTS hits `dispensary_listings_product_idx`
   * (product_id) and PK-joins `dispensaries`; the per-product listing fan-out is
   * a handful of rows, so no new index is warranted.
   */
  private globalVisibilityFilter(): SQL {
    const buyableListingExists = exists(
      this.db
        .select({ one: sql`1` })
        .from(dispensaryListings)
        .innerJoin(dispensaries, eq(dispensaries.id, dispensaryListings.dispensaryId))
        .where(
          and(
            eq(dispensaryListings.productId, products.id),
            eq(dispensaryListings.isActive, true),
            sql`${dispensaryListings.quantityAvailable} > 0`,
            eq(dispensaries.status, 'active'),
            isNull(dispensaries.deletedAt),
          ),
        ),
    );
    return sql`(${products.createdByDispensaryId} IS NULL OR ${buyableListingExists})`;
  }

  private buildSearchFilters(input: {
    readonly query?: string | undefined;
    readonly categoryId?: string | undefined;
    readonly strainType?: StrainType | undefined;
    readonly dispensaryId?: string | undefined;
  }): readonly SQL[] {
    const filters: SQL[] = [eq(products.isActive, true), isNull(products.deletedAt)];
    // Ownership scope. A dispensary-scoped browse sees the admin catalog plus
    // that store's OWN authored products, never another tenant's. The
    // unfiltered/global browse sees the admin catalog plus every vendor-owned
    // product that is actually buyable somewhere (see globalVisibilityFilter).
    if (input.dispensaryId !== undefined) {
      filters.push(
        sql`(${products.createdByDispensaryId} IS NULL OR ${products.createdByDispensaryId} = ${input.dispensaryId})`,
      );
    } else {
      filters.push(this.globalVisibilityFilter());
    }
    if (input.query !== undefined) {
      filters.push(
        sql`${products.searchVector} @@ websearch_to_tsquery('english', ${input.query})`,
      );
    }
    if (input.categoryId !== undefined) {
      filters.push(eq(products.categoryId, input.categoryId));
    }
    if (input.strainType !== undefined) {
      filters.push(eq(products.strainType, input.strainType));
    }
    if (input.dispensaryId !== undefined) {
      filters.push(
        exists(
          this.db
            .select({ one: sql`1` })
            .from(dispensaryListings)
            .where(
              and(
                eq(dispensaryListings.productId, products.id),
                eq(dispensaryListings.dispensaryId, input.dispensaryId),
                eq(dispensaryListings.isActive, true),
                sql`${dispensaryListings.quantityAvailable} > 0`,
              ),
            ),
        ),
      );
    }
    return filters;
  }

  async create(input: Omit<NewProduct, 'id'> & { readonly id?: string }): Promise<Product> {
    const [row] = await this.db
      .insert(products)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('products insert returned no row');
    return row;
  }

  async update(
    id: string,
    patch: Partial<Omit<NewProduct, 'id' | 'createdAt'>>,
  ): Promise<Product | null> {
    const [row] = await this.db
      .update(products)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(products.id, id))
      .returning();
    return row ?? null;
  }

  /**
   * True once any order line was sold as this product: through one of its
   * current listings, or (after a copy-on-write fork repointed those
   * listings) through an order line whose product_snapshot names it. A
   * sold product's `product_type` is locked (audit H-1): the catalog write
   * paths check this first to return a typed 409, and the DB triggers from
   * migration 0027 enforce the same rule. Backed by the SECURITY DEFINER
   * function `dankdash_product_has_sales` so the answer covers every tenant's
   * orders even when RLS scopes the caller to one dispensary.
   */
  async hasSales(id: string): Promise<boolean> {
    const rows = await this.db.execute<{ has_sales: boolean }>(
      sql`SELECT dankdash_product_has_sales(${id}::uuid) AS has_sales`,
    );
    const first = rows[0];
    if (first === undefined)
      throw new RepositoryError('dankdash_product_has_sales returned no row');
    return first.has_sales;
  }

  async softDelete(id: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(products)
      .set({ deletedAt: now, updatedAt: now, isActive: false })
      .where(and(eq(products.id, id), isNull(products.deletedAt)));
  }

  // ── Vendor-owned products ───────────────────────────────────────────────
  // Every method below is scoped by `created_by_dispensary_id`, mirroring the
  // `WHERE dispensary_id = ?` tenant guard on dispensary_listings. A product
  // owned by another dispensary (or an admin-catalog row, which has a NULL
  // owner) returns null/false/[]; cross-tenant access can never distinguish
  // "missing" from "not yours".

  /** A dispensary's own authored products (newest edit first), excluding tombstones. */
  async listForDispensary(dispensaryId: string): Promise<readonly Product[]> {
    return this.db
      .select()
      .from(products)
      .where(and(eq(products.createdByDispensaryId, dispensaryId), isNull(products.deletedAt)))
      .orderBy(desc(products.updatedAt), desc(products.createdAt));
  }

  async findByIdForDispensary(id: string, dispensaryId: string): Promise<Product | null> {
    const [row] = await this.db
      .select()
      .from(products)
      .where(
        and(
          eq(products.id, id),
          eq(products.createdByDispensaryId, dispensaryId),
          isNull(products.deletedAt),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  async updateForDispensary(
    id: string,
    dispensaryId: string,
    patch: Partial<Omit<NewProduct, 'id' | 'createdAt' | 'createdByDispensaryId'>>,
  ): Promise<Product | null> {
    const [row] = await this.db
      .update(products)
      .set({ ...patch, updatedAt: new Date() })
      .where(
        and(
          eq(products.id, id),
          eq(products.createdByDispensaryId, dispensaryId),
          isNull(products.deletedAt),
        ),
      )
      .returning();
    return row ?? null;
  }

  /** Soft-delete a vendor's own product. Returns true when a row was tombstoned. */
  async softDeleteForDispensary(id: string, dispensaryId: string): Promise<boolean> {
    const now = new Date();
    const rows = await this.db
      .update(products)
      .set({ deletedAt: now, updatedAt: now, isActive: false })
      .where(
        and(
          eq(products.id, id),
          eq(products.createdByDispensaryId, dispensaryId),
          isNull(products.deletedAt),
        ),
      )
      .returning({ id: products.id });
    return rows.length > 0;
  }

  /**
   * A SHARED (admin-catalog) product this dispensary carries at least one
   * listing for. The vendor Menu editor issues this to hydrate the product form
   * for a shared catalog item so the operator can edit it — the edit forks a
   * private copy. Returns null when the product is missing, tombstoned,
   * inactive, vendor-owned, or not listed by this dispensary, so the vendor
   * surface maps that to a 404 exactly like an unowned product (a probe cannot
   * distinguish the cases).
   */
  async findSharedListedByDispensary(id: string, dispensaryId: string): Promise<Product | null> {
    const [row] = await this.db
      .select()
      .from(products)
      .where(
        and(
          eq(products.id, id),
          isNull(products.createdByDispensaryId),
          eq(products.isActive, true),
          isNull(products.deletedAt),
          exists(
            this.db
              .select({ one: sql`1` })
              .from(dispensaryListings)
              .where(
                and(
                  eq(dispensaryListings.productId, products.id),
                  eq(dispensaryListings.dispensaryId, dispensaryId),
                ),
              ),
          ),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /**
   * Copy-on-write fork of a shared catalog product into a vendor-owned copy.
   *
   * A vendor editing the product-level fields of a SHARED product it merely
   * lists cannot mutate the shared row — other dispensaries list the same
   * product. Instead, in ONE transaction we:
   *   1. lock this dispensary's listings for the source product (`FOR UPDATE`),
   *      which yields the exact rows to repoint AND serializes concurrent forks
   *      of the same (source, dispensary): a second in-flight fork re-evaluates
   *      the predicate after the winner commits, finds its listings repointed,
   *      matches zero rows, and returns null — no split, no duplicate copy;
   *   2. copy every product column with the caller's patch overlaid, under a
   *      fresh UUIDv7 owned by the caller. `search_vector` is intentionally not
   *      carried — the products trigger recomputes it on insert;
   *   3. repoint ONLY the caller's listings onto the copy; other dispensaries'
   *      listings stay on the shared original.
   *
   * Returns null when the caller has no listing for the source (never listed, or
   * a concurrent fork already repointed them). Lab results (COAs) are NOT
   * copied: they are admin-authored, batch-specific certificates tied to the
   * original SKU, and the vendor product surface never authors them.
   */
  async forkSharedProductForDispensary(input: {
    readonly sourceProductId: string;
    readonly dispensaryId: string;
    readonly patch: Partial<Omit<NewProduct, 'id' | 'createdAt' | 'createdByDispensaryId'>>;
  }): Promise<{ readonly product: Product; readonly repointedListingCount: number } | null> {
    return this.db.transaction(async (tx) => {
      const lockedListings = await tx
        .select({ id: dispensaryListings.id })
        .from(dispensaryListings)
        .where(
          and(
            eq(dispensaryListings.dispensaryId, input.dispensaryId),
            eq(dispensaryListings.productId, input.sourceProductId),
          ),
        )
        .for('update');
      if (lockedListings.length === 0) return null;

      const [source] = await tx
        .select()
        .from(products)
        .where(eq(products.id, input.sourceProductId))
        .limit(1);
      // The source must still be a live shared product. A vendor-owned or
      // tombstoned source is not forkable — the owner path or a 404 applies.
      if (source === undefined) return null;
      if (source.createdByDispensaryId !== null || source.deletedAt !== null || !source.isActive) {
        return null;
      }

      // Copy every authored column explicitly, then overlay the patch. Managed
      // columns (id, timestamps, deletedAt, searchVector, owner) are set fresh
      // or left to defaults/triggers — never carried from the source.
      const copyValues = {
        categoryId: source.categoryId,
        brand: source.brand,
        name: source.name,
        description: source.description,
        productType: source.productType,
        strainType: source.strainType,
        thcMgPerUnit: source.thcMgPerUnit,
        cbdMgPerUnit: source.cbdMgPerUnit,
        weightGramsPerUnit: source.weightGramsPerUnit,
        servingCount: source.servingCount,
        thcMgPerServing: source.thcMgPerServing,
        imageKeys: source.imageKeys,
        effectsTags: source.effectsTags,
        flavorTags: source.flavorTags,
        isActive: source.isActive,
        ...input.patch,
        id: newId(),
        createdByDispensaryId: input.dispensaryId,
      } satisfies NewProduct;

      const [copy] = await tx.insert(products).values(copyValues).returning();
      if (copy === undefined) throw new RepositoryError('products fork insert returned no row');

      const listingIds = lockedListings.map((l) => l.id);
      await tx
        .update(dispensaryListings)
        .set({ productId: copy.id, updatedAt: new Date() })
        .where(inArray(dispensaryListings.id, listingIds));

      return { product: copy, repointedListingCount: listingIds.length };
    });
  }
}

export class DispensaryListingsRepository extends BaseRepository {
  async findById(id: string): Promise<DispensaryListing | null> {
    const [row] = await this.db
      .select()
      .from(dispensaryListings)
      .where(eq(dispensaryListings.id, id))
      .limit(1);
    return row ?? null;
  }

  async findByDispensaryAndSku(
    dispensaryId: string,
    sku: string,
  ): Promise<DispensaryListing | null> {
    const [row] = await this.db
      .select()
      .from(dispensaryListings)
      .where(
        and(eq(dispensaryListings.dispensaryId, dispensaryId), eq(dispensaryListings.sku, sku)),
      )
      .limit(1);
    return row ?? null;
  }

  async listForDispensary(dispensaryId: string): Promise<readonly DispensaryListing[]> {
    return this.db
      .select()
      .from(dispensaryListings)
      .where(
        and(
          eq(dispensaryListings.dispensaryId, dispensaryId),
          eq(dispensaryListings.isActive, true),
        ),
      );
  }

  /**
   * Vendor surface — every listing the dispensary owns, active or not. Inactive
   * rows are still surfaced so the vendor portal can reactivate them without
   * re-creating from scratch (and re-issuing a SKU collision pre-flight).
   * Sorted by updated-then-created so a recent edit lands at the top.
   */
  async listAllForDispensary(dispensaryId: string): Promise<readonly DispensaryListing[]> {
    return this.db
      .select()
      .from(dispensaryListings)
      .where(eq(dispensaryListings.dispensaryId, dispensaryId))
      .orderBy(desc(dispensaryListings.updatedAt), desc(dispensaryListings.createdAt));
  }

  /**
   * Vendor menu — every listing joined to its product so the portal can
   * render the table without an N+1 trip back to the catalog endpoint.
   * Includes soft-deleted and inactive products (`LEFT JOIN ... ON id`) so a
   * vendor whose product was archived globally still sees the row in their
   * own table and knows why it disappeared from the public menu.
   *
   * Sort matches `listAllForDispensary` (updated-then-created desc) so the
   * table reflects the same ordering across the two endpoints. The non-
   * vendor join in `listMenuForDispensary` sorts by brand+name for stable
   * customer-facing display; vendors care about recency.
   */
  async listAllForDispensaryWithProducts(
    dispensaryId: string,
  ): Promise<readonly { readonly listing: DispensaryListing; readonly product: Product }[]> {
    const rows = await this.db
      .select({ listing: dispensaryListings, product: products })
      .from(dispensaryListings)
      .innerJoin(products, eq(dispensaryListings.productId, products.id))
      .where(eq(dispensaryListings.dispensaryId, dispensaryId))
      .orderBy(desc(dispensaryListings.updatedAt), desc(dispensaryListings.createdAt));
    return rows;
  }

  /**
   * Vendor-scoped read — returns the listing only if it belongs to the given
   * dispensary. Crossing dispensary boundaries returns `null`, which the
   * service translates to a 404 so cross-vendor probing cannot distinguish
   * "this listing does not exist" from "this listing belongs to another
   * dispensary".
   */
  async findByIdForDispensary(id: string, dispensaryId: string): Promise<DispensaryListing | null> {
    const [row] = await this.db
      .select()
      .from(dispensaryListings)
      .where(and(eq(dispensaryListings.id, id), eq(dispensaryListings.dispensaryId, dispensaryId)))
      .limit(1);
    return row ?? null;
  }

  /**
   * Public menu read — listings joined to their products in a single round
   * trip, filtered to what a customer can actually buy: active+in-stock
   * listing AND active+non-deleted product. Sorted by product brand then
   * name so the iOS menu screen has stable ordering without re-sorting.
   *
   * The join is server-side rather than two queries + Map merge so the
   * planner can pick the composite `dispensary_listings_dispensary_active_idx`
   * with a hash-join into `products` PK — confirmed via EXPLAIN under the
   * Phase 4.2 integration tests.
   */
  async listMenuForDispensary(
    dispensaryId: string,
  ): Promise<readonly { readonly listing: DispensaryListing; readonly product: Product }[]> {
    const rows = await this.db
      .select({ listing: dispensaryListings, product: products })
      .from(dispensaryListings)
      .innerJoin(products, eq(dispensaryListings.productId, products.id))
      .where(
        and(
          eq(dispensaryListings.dispensaryId, dispensaryId),
          eq(dispensaryListings.isActive, true),
          sql`${dispensaryListings.quantityAvailable} > 0`,
          eq(products.isActive, true),
          isNull(products.deletedAt),
        ),
      )
      .orderBy(products.brand, products.name);
    return rows;
  }

  /**
   * Public cross-dispensary read — every store actively carrying a given
   * product, in-stock, joined to the store so the consumer can see (and pick)
   * which dispensary a search hit resolves to. This is the read the consumer
   * app issues when a product is opened from *search* (which is dispensary-
   * agnostic): a product can be listed by many stores at different prices, so
   * the client resolves a concrete listing before it can enqueue a cart line.
   *
   * Filters mirror `listMenuForDispensary` (active + in-stock listing) and add
   * the dispensary-side gate the menu path enforces via its own `getById`
   * pre-flight: only `active`, non-deleted stores surface, so a paused or
   * tombstoned dispensary never leaks an addable listing.
   *
   * Ordered by `price_cents, id` so the "cheapest listing" default the client
   * picks is deterministic and pagination is stable. The `product_id` filter
   * hits `dispensary_listings_product_idx`; the join to `dispensaries` is a PK
   * lookup — no full scan. The per-product result set is small (a handful of
   * stores), so the price sort over the filtered rows is cheap.
   */
  async listAvailableForProduct(
    productId: string,
    input: { readonly limit: number; readonly offset: number },
  ): Promise<{
    readonly results: readonly {
      readonly listing: DispensaryListing;
      readonly dispensaryName: string;
    }[];
    readonly total: number;
  }> {
    const whereClause = and(
      eq(dispensaryListings.productId, productId),
      eq(dispensaryListings.isActive, true),
      sql`${dispensaryListings.quantityAvailable} > 0`,
      eq(dispensaries.status, 'active'),
      isNull(dispensaries.deletedAt),
    );

    const [rows, totalRows] = await Promise.all([
      this.db
        .select({
          listing: dispensaryListings,
          dba: dispensaries.dba,
          legalName: dispensaries.legalName,
        })
        .from(dispensaryListings)
        .innerJoin(dispensaries, eq(dispensaryListings.dispensaryId, dispensaries.id))
        .where(whereClause)
        .orderBy(dispensaryListings.priceCents, dispensaryListings.id)
        .limit(input.limit)
        .offset(input.offset),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(dispensaryListings)
        .innerJoin(dispensaries, eq(dispensaryListings.dispensaryId, dispensaries.id))
        .where(whereClause),
    ]);

    return {
      // The public storefront name is the DBA when present, else the legal
      // name — same precedence the iOS `Dispensary.displayName` uses.
      results: rows.map((r) => ({ listing: r.listing, dispensaryName: r.dba ?? r.legalName })),
      total: totalRows[0]?.count ?? 0,
    };
  }

  async create(
    input: Omit<NewDispensaryListing, 'id'> & { readonly id?: string },
  ): Promise<DispensaryListing> {
    const [row] = await this.db
      .insert(dispensaryListings)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('dispensary_listings insert returned no row');
    return row;
  }

  async update(
    id: string,
    patch: Partial<Omit<NewDispensaryListing, 'id' | 'createdAt'>>,
  ): Promise<DispensaryListing | null> {
    const [row] = await this.db
      .update(dispensaryListings)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(dispensaryListings.id, id))
      .returning();
    return row ?? null;
  }

  /**
   * Vendor-scoped update — atomic combined existence + ownership check via
   * `WHERE id = ? AND dispensary_id = ?`. Cross-dispensary attempts match
   * zero rows and return `null`, which the service maps to 404 (matching
   * the find behaviour so the response does not distinguish "missing" from
   * "owned by another vendor").
   */
  async updateForDispensary(
    id: string,
    dispensaryId: string,
    patch: Partial<Omit<NewDispensaryListing, 'id' | 'createdAt' | 'dispensaryId'>>,
  ): Promise<DispensaryListing | null> {
    const [row] = await this.db
      .update(dispensaryListings)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(dispensaryListings.id, id), eq(dispensaryListings.dispensaryId, dispensaryId)))
      .returning();
    return row ?? null;
  }

  /**
   * Vendor-scoped soft delete — flips `is_active` to false. The schema has no
   * `deleted_at` column on listings because historical orders reference the
   * row by FK (`ON DELETE RESTRICT`); deletion in this context means the
   * listing leaves the public menu surface and the SKU is released for a new
   * listing to claim. Returns `true` when the row was found and flipped,
   * `false` when no matching row exists for the dispensary.
   */
  async softDeleteForDispensary(id: string, dispensaryId: string): Promise<boolean> {
    // Match only `is_active = true` so a second delete returns false. The
    // vendor service relies on that to surface a typed 404 instead of an
    // idempotent 204 — the API contract says the second call cannot
    // distinguish "already deleted" from "never existed for this vendor".
    const [row] = await this.db
      .update(dispensaryListings)
      .set({ isActive: false, updatedAt: new Date() })
      .where(
        and(
          eq(dispensaryListings.id, id),
          eq(dispensaryListings.dispensaryId, dispensaryId),
          eq(dispensaryListings.isActive, true),
        ),
      )
      .returning({ id: dispensaryListings.id });
    return row !== undefined;
  }

  /**
   * Bulk lookup keyed by id, no lock. Used by the cart service to refresh
   * line prices on every read and by the compliance preview to build the
   * evaluation context — neither needs serialization with concurrent
   * writers since both are advisory reads.
   */
  async findManyByIds(ids: readonly string[]): Promise<readonly DispensaryListing[]> {
    if (ids.length === 0) return [];
    return this.db.select().from(dispensaryListings).where(inArray(dispensaryListings.id, ids));
  }

  /**
   * Bulk SELECT ... FOR UPDATE on a set of listings. The checkout
   * transaction calls this after locking the cart row so a concurrent
   * checkout of a cart that overlaps on any listing waits for the
   * in-flight one to commit (and decrement inventory) before re-reading
   * `quantityAvailable`. The pairing of cart lock → listings lock is the
   * primary defense against a "two carts, both pass the inventory check,
   * both decrement, total goes negative" race.
   *
   * MUST be called inside a transaction. Rows are locked (and returned) in
   * primary-key order: every multi-listing locker (this method and the
   * order inventory restore in `orders.repo.ts`) takes listing locks in
   * `ORDER BY id`, so two of them over overlapping listings queue instead
   * of deadlocking. Callers still join back to their cart lines by id.
   */
  async findManyByIdsForUpdate(ids: readonly string[]): Promise<readonly DispensaryListing[]> {
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(dispensaryListings)
      .where(inArray(dispensaryListings.id, ids))
      .orderBy(asc(dispensaryListings.id))
      .for('update');
  }

  /**
   * Stamp `lastSyncedAt = now` on every active listing the dispensary owns.
   * Returns the count of rows touched so the caller can surface a "synced
   * N listings" message without re-listing the table.
   *
   * Used by the vendor portal's manual-sync affordance (POST
   * /v1/vendor/listings/sync). Async POS reconciliation lands in a follow-up
   * phase; today this gives the vendor an idempotent "I know what I'm
   * looking at" gesture and primes the same column the async sync will
   * update later, so consumers (menu projection, staleness banner) never
   * have to learn two code paths.
   *
   * Only active rows are updated — a deactivated listing isn't visible on
   * the public menu and there is no Metrc transaction generating its
   * inventory either, so a sync stamp would be misleading. Bulk-update via
   * a single UPDATE rather than a per-row loop because both the DB
   * round-trip overhead and the index-update fanout are fixed regardless
   * of result-set size.
   *
   * Returned `syncedAt` is the timestamp written to the rows so the
   * caller can return it to the client without a re-select.
   */
  async stampActiveSyncedForDispensary(
    dispensaryId: string,
  ): Promise<{ readonly updated: number; readonly syncedAt: Date }> {
    const now = new Date();
    const rows = await this.db
      .update(dispensaryListings)
      .set({ lastSyncedAt: now, updatedAt: now })
      .where(
        and(
          eq(dispensaryListings.dispensaryId, dispensaryId),
          eq(dispensaryListings.isActive, true),
        ),
      )
      .returning({ id: dispensaryListings.id });
    return { updated: rows.length, syncedAt: now };
  }

  /**
   * Atomic conditional decrement — returns the updated row only if there was
   * enough inventory. Returns `null` if the listing is missing or under-stocked.
   * The check happens server-side so concurrent decrements stay race-free.
   */
  async decrementInventory(id: string, quantity: number): Promise<DispensaryListing | null> {
    if (quantity <= 0) throw new RangeError('decrementInventory: quantity must be positive');
    const [row] = await this.db
      .update(dispensaryListings)
      .set({
        quantityAvailable: sql`${dispensaryListings.quantityAvailable} - ${quantity}`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(dispensaryListings.id, id),
          sql`${dispensaryListings.quantityAvailable} >= ${quantity}`,
        ),
      )
      .returning();
    return row ?? null;
  }
}

export class ProductLabResultsRepository extends BaseRepository {
  async create(
    input: Omit<NewProductLabResult, 'id'> & { readonly id?: string },
  ): Promise<ProductLabResult> {
    const [row] = await this.db
      .insert(productLabResults)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('product_lab_results insert returned no row');
    return row;
  }

  async listForProduct(productId: string): Promise<readonly ProductLabResult[]> {
    return this.db
      .select()
      .from(productLabResults)
      .where(eq(productLabResults.productId, productId))
      .orderBy(desc(productLabResults.testedAt));
  }

  /**
   * Pre-flight duplicate-batch lookup for admin lab-result creation. Matches
   * the unique constraint `product_lab_results_product_batch_uq` so the
   * service can translate a duplicate into a typed 409 before the DB does.
   */
  async findByProductIdAndBatchId(
    productId: string,
    batchId: string,
  ): Promise<ProductLabResult | null> {
    const [row] = await this.db
      .select()
      .from(productLabResults)
      .where(
        and(eq(productLabResults.productId, productId), eq(productLabResults.batchId, batchId)),
      )
      .limit(1);
    return row ?? null;
  }
}
