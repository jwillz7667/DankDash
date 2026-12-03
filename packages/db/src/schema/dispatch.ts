import { sql } from 'drizzle-orm';
import {
  bigserial,
  date,
  index,
  integer,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, geographyPoint, type GeoPoint } from './custom-types.js';
import { driverStatus, offerStatus } from './enums.js';
import { users } from './identity.js';
import { orders } from './orders.js';

export const drivers = pgTable(
  'drivers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'restrict' }),
    licenseNumberHash: bytea('license_number_hash').notNull(),
    vehicleMake: text('vehicle_make'),
    vehicleModel: text('vehicle_model'),
    vehicleYear: integer('vehicle_year'),
    vehiclePlate: text('vehicle_plate'),
    vehicleColor: text('vehicle_color'),
    insuranceDocKey: text('insurance_doc_key'),
    // Private-bucket object keys for the onboarding license + registration
    // scans (migration 0030). Restricted: keys only, the bytes never leave
    // the private bucket except through short-lived presigned GETs.
    licenseDocKey: text('license_doc_key'),
    registrationDocKey: text('registration_doc_key'),
    insuranceExpiresAt: date('insurance_expires_at'),
    backgroundCheckPassedAt: date('background_check_passed_at'),
    backgroundCheckProviderRef: text('background_check_provider_ref'),
    // Aeropay bank-account id for driver payouts (instant cashout + the
    // nightly batch job). Restricted (spec §8.1): never returned to a client,
    // never logged; the driver bank-link status surface exposes a boolean
    // only. Written solely by the `bank_account.linked` webhook once Aeropay
    // confirms a `driver:<userId>`-namespaced link. Mirrors
    // `dispensaries.aeropay_account_ref`.
    /** Legacy plaintext (Restricted); NULLed on write, read as fallback only. */
    aeropayAccountRef: text('aeropay_account_ref'),
    /** Sealed payout bank ref (context `drivers.aeropay_account_ref_enc`). */
    aeropayAccountRefEnc: bytea('aeropay_account_ref_enc'),
    currentStatus: driverStatus('current_status').notNull().default('offline'),
    lastStatusChangeAt: timestamp('last_status_change_at', { withTimezone: true, mode: 'date' })
      .notNull()
      .defaultNow(),
    currentLocation: geographyPoint('current_location'),
    currentLocationUpdatedAt: timestamp('current_location_updated_at', {
      withTimezone: true,
      mode: 'date',
    }),
    currentOrderId: uuid('current_order_id').references(() => orders.id),
    ratingAvg: numeric('rating_avg', { precision: 3, scale: 2 }),
    ratingCount: integer('rating_count').notNull().default(0),
    totalDeliveries: integer('total_deliveries').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (table) => [
    // Spatial partial index on current_location WHERE status='online' is emitted
    // from raw migration SQL (PostGIS GIST).
    index('drivers_current_order_idx')
      .on(table.currentOrderId)
      .where(sql`${table.currentOrderId} IS NOT NULL`),
  ],
);

export const driverShifts = pgTable(
  'driver_shifts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id, { onDelete: 'restrict' }),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
    startingLocation: geographyPoint('starting_location'),
    endingLocation: geographyPoint('ending_location'),
    totalMiles: numeric('total_miles', { precision: 8, scale: 2 }),
    totalDeliveries: integer('total_deliveries').notNull().default(0),
    totalEarningsCents: integer('total_earnings_cents').notNull().default(0),
  },
  (table) => [
    index('driver_shifts_driver_idx').on(table.driverId, table.startedAt),
    index('driver_shifts_active_idx')
      .on(table.driverId)
      .where(sql`${table.endedAt} IS NULL`),
  ],
);

/**
 * High-volume hot table — declarative range partition by week on
 * `recorded_at`. Defined in raw migration SQL because Drizzle does not
 * emit PARTITION BY clauses; this export carries the column shape.
 *
 * Primary key is `(id, recorded_at)` (Postgres requirement for partitioned
 * unique constraints). `id` is `bigserial` for cheap ordering on insert.
 */
export const driverLocationHistory = pgTable(
  'driver_location_history',
  {
    id: bigserial('id', { mode: 'bigint' }),
    driverId: uuid('driver_id').notNull(),
    orderId: uuid('order_id'),
    location: geographyPoint('location').notNull(),
    accuracyMeters: numeric('accuracy_meters', { precision: 8, scale: 2 }),
    speedMps: numeric('speed_mps', { precision: 6, scale: 2 }),
    headingDeg: numeric('heading_deg', { precision: 5, scale: 2 }),
    batteryPct: smallint('battery_pct'),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull(),
    /**
     * Redis stream entry id that produced the row (migration 0032). Unique
     * together with `recorded_at` (`dlh_ingest_key_unique`, declared in raw
     * SQL because the table is partitioned) so a redelivered entry is a
     * no-op. NULL for rows written before 0032.
     */
    ingestKey: text('ingest_key'),
  },
  () => [
    // PK and partition declared in raw migration SQL.
  ],
);

export const dispatchOffers = pgTable(
  'dispatch_offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    driverId: uuid('driver_id')
      .notNull()
      .references(() => drivers.id, { onDelete: 'restrict' }),
    offeredAt: timestamp('offered_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    payoutEstimateCents: integer('payout_estimate_cents').notNull(),
    distanceMiles: numeric('distance_miles', { precision: 6, scale: 2 }).notNull(),
    status: offerStatus('status').notNull().default('offered'),
    respondedAt: timestamp('responded_at', { withTimezone: true, mode: 'date' }),
    declineReason: text('decline_reason'),
  },
  (table) => [
    index('dispatch_offers_order_idx').on(table.orderId),
    index('dispatch_offers_driver_idx').on(table.driverId, table.offeredAt),
    index('dispatch_offers_active_idx')
      .on(table.expiresAt)
      .where(sql`${table.status} = 'offered'`),
    // At most one live offer per order (migration 0029, audit L-19). An
    // overlapping dispatch tick or a second worker replica that races the
    // INSERT gets a unique violation instead of a duplicate offer.
    uniqueIndex('dispatch_offers_one_live_per_order_uq')
      .on(table.orderId)
      .where(sql`${table.status} = 'offered'`),
  ],
);

export type DriverDbRow = typeof drivers.$inferSelect;
/**
 * Public driver shape — `currentLocation` parsed from `ST_AsGeoJSON`;
 * `aeropayAccountRef` decrypted (the sealed column stays in the repo).
 */
export type Driver = Omit<DriverDbRow, 'currentLocation' | 'aeropayAccountRefEnc'> & {
  readonly currentLocation: GeoPoint | null;
};
export type DriverDbInsert = typeof drivers.$inferInsert;
export type NewDriver = Omit<DriverDbInsert, 'aeropayAccountRefEnc'>;

type DriverShiftDbRow = typeof driverShifts.$inferSelect;
/** Public shift shape — start/end locations parsed from `ST_AsGeoJSON`. */
export type DriverShift = Omit<DriverShiftDbRow, 'startingLocation' | 'endingLocation'> & {
  readonly startingLocation: GeoPoint | null;
  readonly endingLocation: GeoPoint | null;
};
export type NewDriverShift = typeof driverShifts.$inferInsert;

type DriverLocationHistoryDbRow = typeof driverLocationHistory.$inferSelect;
/** Public location-history shape — `location` parsed from `ST_AsGeoJSON`. */
export type DriverLocationHistoryRow = Omit<DriverLocationHistoryDbRow, 'location'> & {
  readonly location: GeoPoint;
};
export type NewDriverLocationHistoryRow = typeof driverLocationHistory.$inferInsert;

export type DispatchOffer = typeof dispatchOffers.$inferSelect;
export type NewDispatchOffer = typeof dispatchOffers.$inferInsert;
