/**
 * Named seed scenarios for integration tests.
 *
 * `seedScenario(db, name)` populates a fresh schema with a specific fixture
 * shape so tests can write `await seedScenario(db, 'happy-path')` instead of
 * hand-rolling inserts in each suite. Each scenario truncates first to
 * guarantee a known starting state, then layers in the fixtures.
 *
 * Available scenarios:
 *   - 'default'        Full deterministic catalog (delegates to @dankdash/db seed).
 *   - 'empty'          Truncate only — used by tests asserting empty-DB behavior.
 *   - 'minimal'        One dispensary, one customer, one product, one listing.
 *     For tests that need *just enough* state without the full catalog cost.
 */
import {
  type Database,
  dispensaries,
  dispensaryListings,
  pointToSql,
  polygonToSql,
  productCategories,
  products,
  seed,
  type SeedSummary,
  stableUuid,
  truncateSeedTables,
  users,
} from '@dankdash/db';
import { pino } from 'pino';

export type ScenarioName = 'default' | 'empty' | 'minimal';

export interface SeedScenarioResult {
  readonly scenario: ScenarioName;
  readonly summary: Partial<SeedSummary>;
}

const SILENT_LOGGER = pino({ level: 'silent' });

/** Stable ids for the 'minimal' scenario, so tests can reference them directly. */
export const MINIMAL_SCENARIO_IDS = {
  userId: stableUuid('minimal-user', 'alice'),
  dispensaryId: stableUuid('minimal-dispensary', 'downtown'),
  categoryId: stableUuid('minimal-category', 'flower'),
  productId: stableUuid('minimal-product', 'house-flower'),
  listingId: stableUuid(
    'minimal-listing',
    `${stableUuid('minimal-dispensary', 'downtown')}:${stableUuid('minimal-product', 'house-flower')}`,
  ),
} as const;

// Sale hours inside the MN 08:00-02:00 cap (the dispensary may only narrow it).
const MINIMAL_HOURS = Object.fromEntries(
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [
    day,
    { open: '08:00', close: '02:00' },
  ]),
);

async function seedMinimal(db: Database): Promise<Partial<SeedSummary>> {
  const ids = MINIMAL_SCENARIO_IDS;

  // Typed Drizzle inserts: every value is a bound parameter and the column
  // set is checked against the schema at compile time, so the fixture cannot
  // drift from the real tables again (audit I-1). No Restricted column (DOB,
  // ID numbers) is written: the scenario needs a customer, not a KYC record.
  await db.insert(users).values({
    id: ids.userId,
    email: 'alice@example.test',
    passwordHash: '$seed$placeholder-not-argon2-do-not-use-in-prod',
    role: 'customer',
    status: 'active',
    firstName: 'Alice',
    lastName: 'Customer',
  });

  await db.insert(dispensaries).values({
    id: ids.dispensaryId,
    legalName: 'Minimal Dispensary LLC',
    dba: 'Minimal',
    licenseNumber: 'MN-TEST-001',
    licenseType: 'retailer',
    licenseIssuedAt: '2025-01-01',
    licenseExpiresAt: '2030-01-01',
    addressLine1: '100 Test St',
    city: 'Minneapolis',
    region: 'MN',
    postalCode: '55401',
    location: pointToSql({ type: 'Point', coordinates: [-93.265, 44.978] }),
    deliveryPolygon: polygonToSql({
      type: 'Polygon',
      coordinates: [
        [
          [-93.3, 44.95],
          [-93.2, 44.95],
          [-93.2, 45.0],
          [-93.3, 45.0],
          [-93.3, 44.95],
        ],
      ],
    }),
    hoursJson: MINIMAL_HOURS,
    isAcceptingOrders: true,
    status: 'active',
  });

  await db.insert(productCategories).values({
    id: ids.categoryId,
    slug: 'flower',
    displayName: 'Flower',
  });

  await db.insert(products).values({
    id: ids.productId,
    categoryId: ids.categoryId,
    brand: 'Test Brand',
    name: 'House Flower 3.5g',
    productType: 'flower',
    strainType: 'hybrid',
    thcMgPerUnit: '525',
    weightGramsPerUnit: '3.5',
    isActive: true,
  });

  await db.insert(dispensaryListings).values({
    id: ids.listingId,
    dispensaryId: ids.dispensaryId,
    productId: ids.productId,
    sku: 'TEST-001',
    priceCents: 4500,
    quantityAvailable: 100,
    isActive: true,
  });

  return { users: 1, dispensaries: 1, products: 1, listings: 1 };
}

export async function seedScenario(db: Database, name: ScenarioName): Promise<SeedScenarioResult> {
  await truncateSeedTables(db);

  if (name === 'empty') {
    return { scenario: 'empty', summary: {} };
  }

  if (name === 'minimal') {
    const summary = await seedMinimal(db);
    return { scenario: 'minimal', summary };
  }

  // Default — full deterministic fixture set. seed() does its own truncate
  // so the duplicate is wasted work; passing truncate: false here cooperates.
  const summary = await seed({ db, logger: SILENT_LOGGER, truncate: false });
  return { scenario: 'default', summary };
}
