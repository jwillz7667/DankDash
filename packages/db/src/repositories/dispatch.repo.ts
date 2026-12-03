import { RepositoryError } from '@dankdash/types';
import { and, asc, desc, eq, gt, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import { openColumn, sealColumn } from '../column-protection.js';
import { STALE_SHIFT_INACTIVITY_MS, isDriverShiftStale } from '../domain/driver-shift-staleness.js';
import { ENCRYPTION_CONTEXT } from '../encryption.js';
import { type GeoPoint } from '../schema/custom-types.js';
import {
  dispatchOffers,
  driverLocationHistory,
  driverShifts,
  drivers,
  type DispatchOffer,
  type Driver,
  type DriverDbInsert,
  type DriverLocationHistoryRow,
  type DriverShift,
  type NewDispatchOffer,
  type NewDriver,
  type NewDriverLocationHistoryRow,
  type NewDriverShift,
} from '../schema/dispatch.js';
import { dispensaries } from '../schema/dispensaries.js';
import { type DriverStatus, type OfferStatus } from '../schema/enums.js';
import { parsePoint, pointToSql } from '../schema/geo.js';
import { orders } from '../schema/orders.js';
import { BaseRepository, newId } from './base.js';

/**
 * Business time zone for calendar-date comparisons done in SQL. Mirrors
 * `MN_DEFAULT_TIMEZONE` in @dankdash/compliance, which this package does not
 * depend on.
 */
const BUSINESS_TIME_ZONE = 'America/Chicago';

/**
 * Row shape returned by the dispatch-candidate query — exactly the
 * fields `@dankdash/dispatch` needs for its `DispatchCandidate`
 * interface, plus the raw distance from the dispensary so the
 * scorer can normalise it. Kept narrow so we don't drag the full
 * Driver row (and its parsed GeoPoint location) through the
 * candidate scan.
 */
export interface DispatchCandidateRow {
  readonly driverId: string;
  readonly distanceMeters: number;
  readonly ratingAvg: number | null;
  readonly ratingCount: number;
  readonly lastDeliveryAt: Date | null;
}

/**
 * Row shape for the open-pool available-deliveries query. One row per
 * order sitting in `awaiting_driver` within the dispatch radius of the
 * online driver asking — everything the dasher map needs to draw the
 * pickup pin, the floating tip, and (on tap) the dispensary→dropoff
 * route, without a second round-trip.
 *
 * Coords are plain `number` (WGS84 lat/lng). `distanceMeters` is the
 * beeline from the driver's current location to the dispensary —
 * surfaced so the map can sort nearest-first and show "X mi away".
 */
export interface AvailableDeliveryRow {
  readonly orderId: string;
  readonly shortCode: string;
  readonly dispensaryId: string;
  readonly pickupName: string;
  readonly pickupLat: number;
  readonly pickupLng: number;
  readonly dropoffLat: number;
  readonly dropoffLng: number;
  readonly tipCents: number;
  readonly totalCents: number;
  readonly distanceMeters: number;
  readonly awaitingDriverAt: Date | null;
}

/**
 * Row returned by {@link DispatchOffersRepository.expireStale} — the
 * identifying fields a caller needs to fan an `offer:expired` realtime
 * event to the driver whose offer just timed out. Narrow on purpose: the
 * expiry job never needs the full offer row, only who to notify.
 */
export interface ExpiredOffer {
  readonly id: string;
  readonly orderId: string;
  readonly driverId: string;
}

/**
 * Identifying fields for one open shift the auto-expiry cron found stale —
 * enough to drive the per-shift atomic close + the `driver:shift_ended`
 * realtime fan-out (`driverId` is `drivers.id`, matching the socket room key).
 */
export interface StaleOpenShift {
  readonly shiftId: string;
  readonly driverId: string;
}

/**
 * Result of a successful atomic stale-shift close. `null` is returned instead
 * when the shift self-healed under the lock (driver came back, took a
 * delivery, or another worker/API path already closed it).
 */
export interface ExpiredStaleShift {
  readonly shiftId: string;
  readonly driverId: string;
}

/**
 * Driver statuses that mean an active delivery is in flight — a shift in one
 * of these is NEVER auto-ended (it would orphan the order). Mirrors the API's
 * `STATUS_BLOCKS_SHIFT_END`.
 */
const ACTIVE_DELIVERY_STATUSES: readonly DriverStatus[] = ['en_route_pickup', 'en_route_dropoff'];

interface DriverRow extends Omit<Driver, 'currentLocation'> {
  readonly currentLocation: string | null;
  readonly aeropayAccountRefEnc: Uint8Array | null;
}

interface DriverShiftRow extends Omit<DriverShift, 'startingLocation' | 'endingLocation'> {
  readonly startingLocation: string | null;
  readonly endingLocation: string | null;
}

interface DriverLocationHistoryDbRow extends Omit<DriverLocationHistoryRow, 'location'> {
  readonly location: string;
}

const CURRENT_LOCATION_SQL = sql<
  string | null
>`CASE WHEN ${drivers.currentLocation} IS NULL THEN NULL ELSE ST_AsGeoJSON(${drivers.currentLocation}) END`;

const SHIFT_START_SQL = sql<
  string | null
>`CASE WHEN ${driverShifts.startingLocation} IS NULL THEN NULL ELSE ST_AsGeoJSON(${driverShifts.startingLocation}) END`;

const SHIFT_END_SQL = sql<
  string | null
>`CASE WHEN ${driverShifts.endingLocation} IS NULL THEN NULL ELSE ST_AsGeoJSON(${driverShifts.endingLocation}) END`;

const LOCATION_HISTORY_SQL = sql<string>`ST_AsGeoJSON(${driverLocationHistory.location})`;

const SHIFT_COLUMNS = {
  id: driverShifts.id,
  driverId: driverShifts.driverId,
  startedAt: driverShifts.startedAt,
  endedAt: driverShifts.endedAt,
  startingLocation: SHIFT_START_SQL,
  endingLocation: SHIFT_END_SQL,
  totalMiles: driverShifts.totalMiles,
  totalDeliveries: driverShifts.totalDeliveries,
  totalEarningsCents: driverShifts.totalEarningsCents,
} as const;

const LOCATION_HISTORY_COLUMNS = {
  id: driverLocationHistory.id,
  driverId: driverLocationHistory.driverId,
  orderId: driverLocationHistory.orderId,
  location: LOCATION_HISTORY_SQL,
  accuracyMeters: driverLocationHistory.accuracyMeters,
  speedMps: driverLocationHistory.speedMps,
  headingDeg: driverLocationHistory.headingDeg,
  batteryPct: driverLocationHistory.batteryPct,
  recordedAt: driverLocationHistory.recordedAt,
  ingestKey: driverLocationHistory.ingestKey,
} as const;

function inflateShift(row: DriverShiftRow): DriverShift {
  return {
    ...row,
    startingLocation: row.startingLocation === null ? null : parsePoint(row.startingLocation),
    endingLocation: row.endingLocation === null ? null : parsePoint(row.endingLocation),
  };
}

function inflateLocationHistory(row: DriverLocationHistoryDbRow): DriverLocationHistoryRow {
  return { ...row, location: parsePoint(row.location) };
}

const DRIVER_COLUMNS = {
  id: drivers.id,
  userId: drivers.userId,
  licenseNumberHash: drivers.licenseNumberHash,
  vehicleMake: drivers.vehicleMake,
  vehicleModel: drivers.vehicleModel,
  vehicleYear: drivers.vehicleYear,
  vehiclePlate: drivers.vehiclePlate,
  vehicleColor: drivers.vehicleColor,
  insuranceDocKey: drivers.insuranceDocKey,
  licenseDocKey: drivers.licenseDocKey,
  registrationDocKey: drivers.registrationDocKey,
  insuranceExpiresAt: drivers.insuranceExpiresAt,
  backgroundCheckPassedAt: drivers.backgroundCheckPassedAt,
  backgroundCheckProviderRef: drivers.backgroundCheckProviderRef,
  aeropayAccountRef: drivers.aeropayAccountRef,
  aeropayAccountRefEnc: drivers.aeropayAccountRefEnc,
  currentStatus: drivers.currentStatus,
  lastStatusChangeAt: drivers.lastStatusChangeAt,
  currentLocation: CURRENT_LOCATION_SQL,
  currentLocationUpdatedAt: drivers.currentLocationUpdatedAt,
  currentOrderId: drivers.currentOrderId,
  ratingAvg: drivers.ratingAvg,
  ratingCount: drivers.ratingCount,
  totalDeliveries: drivers.totalDeliveries,
  createdAt: drivers.createdAt,
  updatedAt: drivers.updatedAt,
} as const;

function inflateDriver(row: DriverRow): Driver {
  const { aeropayAccountRefEnc, ...rest } = row;
  return {
    ...rest,
    aeropayAccountRef: openColumn(
      aeropayAccountRefEnc,
      rest.aeropayAccountRef,
      ENCRYPTION_CONTEXT.DRIVER_AEROPAY_ACCOUNT_REF,
    ),
    currentLocation: row.currentLocation === null ? null : parsePoint(row.currentLocation),
  };
}

/** Seal the Restricted payout bank ref; see `sealDispensaryWrite`. */
function sealDriverWrite<T extends { readonly aeropayAccountRef?: string | null | undefined }>(
  input: T,
): Omit<T, 'aeropayAccountRef'> &
  Pick<DriverDbInsert, 'aeropayAccountRef' | 'aeropayAccountRefEnc'> {
  const { aeropayAccountRef, ...rest } = input;
  if (aeropayAccountRef === undefined) return rest;
  return {
    ...rest,
    aeropayAccountRef: null,
    aeropayAccountRefEnc:
      sealColumn(aeropayAccountRef, ENCRYPTION_CONTEXT.DRIVER_AEROPAY_ACCOUNT_REF) ?? null,
  };
}

export class DriversRepository extends BaseRepository {
  async findById(id: string): Promise<Driver | null> {
    const [row] = await this.db
      .select(DRIVER_COLUMNS)
      .from(drivers)
      .where(eq(drivers.id, id))
      .limit(1);
    return row === undefined ? null : inflateDriver(row);
  }

  async findByUserId(userId: string): Promise<Driver | null> {
    const [row] = await this.db
      .select(DRIVER_COLUMNS)
      .from(drivers)
      .where(eq(drivers.userId, userId))
      .limit(1);
    return row === undefined ? null : inflateDriver(row);
  }

  /**
   * `SELECT … FOR UPDATE` on a drivers row. Must run inside a
   * transaction (Postgres rejects FOR UPDATE on an autocommitted
   * statement) — callers serialise around the lock so concurrent
   * shift-start / shift-end / offer-accept paths cannot interleave on
   * the same driver. Returns `null` if no row exists; callers map that
   * to whatever domain error fits (DriverError NOT_FOUND, etc.).
   */
  async findByIdForUpdate(id: string): Promise<Driver | null> {
    const [row] = await this.db
      .select(DRIVER_COLUMNS)
      .from(drivers)
      .where(eq(drivers.id, id))
      .for('update')
      .limit(1);
    return row === undefined ? null : inflateDriver(row);
  }

  async listOnline(): Promise<readonly Driver[]> {
    const rows = await this.db
      .select(DRIVER_COLUMNS)
      .from(drivers)
      .where(eq(drivers.currentStatus, 'online'));
    return rows.map((row) => inflateDriver(row));
  }

  async create(input: Omit<NewDriver, 'id'> & { readonly id?: string }): Promise<Driver> {
    const id = input.id ?? newId();
    const [inserted] = await this.db
      .insert(drivers)
      .values({ ...sealDriverWrite(input), id })
      .returning({ id: drivers.id });
    if (inserted === undefined) throw new RepositoryError('drivers insert returned no row');
    const row = await this.findById(inserted.id);
    if (row === null) throw new RepositoryError(`drivers ${inserted.id} disappeared after insert`);
    return row;
  }

  /**
   * Patch updatable columns on a drivers row. Identity (userId,
   * licenseNumberHash) and status fields (currentStatus, currentOrderId,
   * currentLocation) are deliberately excluded — those flow through
   * setStatus/setCurrentOrder/updateLocation so the lifecycle invariants
   * stay in one place.
   */
  async update(
    id: string,
    patch: Partial<
      Omit<
        NewDriver,
        | 'id'
        | 'userId'
        | 'licenseNumberHash'
        | 'currentStatus'
        | 'currentOrderId'
        | 'currentLocation'
        | 'currentLocationUpdatedAt'
        | 'lastStatusChangeAt'
        | 'createdAt'
        | 'ratingAvg'
        | 'ratingCount'
        | 'totalDeliveries'
      >
    >,
  ): Promise<Driver | null> {
    const [updated] = await this.db
      .update(drivers)
      .set({ ...sealDriverWrite(patch), updatedAt: new Date() })
      .where(eq(drivers.id, id))
      .returning({ id: drivers.id });
    if (updated === undefined) return null;
    return this.findById(updated.id);
  }

  async setStatus(id: string, status: DriverStatus): Promise<void> {
    const now = new Date();
    await this.db
      .update(drivers)
      .set({ currentStatus: status, lastStatusChangeAt: now, updatedAt: now })
      .where(eq(drivers.id, id));
  }

  async setCurrentOrder(id: string, orderId: string | null): Promise<void> {
    await this.db
      .update(drivers)
      .set({ currentOrderId: orderId, updatedAt: new Date() })
      .where(eq(drivers.id, id));
  }

  /**
   * Release a driver from `orderId`: clear `current_order_id` and set the
   * driver's status (`online` by default — back on shift and dispatchable)
   * in ONE conditional UPDATE. Matches only while the driver still holds
   * exactly that order, so a stale caller can never clear an assignment the
   * driver picked up since. Returns whether a row was released.
   *
   * Callers run this in the same transaction as the order transition that
   * ends the driver's custody (DRIVER_DELIVERED, DRIVER_RETURNED,
   * DRIVER_CANCELED), so "order finished" and "driver free" commit together.
   */
  async releaseFromOrder(
    id: string,
    orderId: string,
    nextStatus: DriverStatus = 'online',
  ): Promise<boolean> {
    const now = new Date();
    const released = await this.db
      .update(drivers)
      .set({
        currentOrderId: null,
        currentStatus: nextStatus,
        lastStatusChangeAt: now,
        updatedAt: now,
      })
      .where(and(eq(drivers.id, id), eq(drivers.currentOrderId, orderId)))
      .returning({ id: drivers.id });
    return released.length > 0;
  }

  /**
   * Proximity facts for an open-pool claim, evaluated in SQL against the
   * driver's stored position and the order's dispensary: whether the
   * driver is within `maxRadiusMeters` of the pickup (`ST_DWithin` on
   * geography, meters) and when that position was last reported. A driver
   * with no stored position is never within range. Returns `null` when the
   * driver or the order does not exist.
   */
  async claimProximity(
    id: string,
    orderId: string,
    maxRadiusMeters: number,
  ): Promise<{
    readonly withinRadius: boolean;
    readonly locationUpdatedAt: Date | null;
  } | null> {
    const [row] = await this.db
      .select({
        withinRadius: sql<boolean>`COALESCE(ST_DWithin(${drivers.currentLocation}, ${dispensaries.location}, ${maxRadiusMeters}), false)`,
        locationUpdatedAt: drivers.currentLocationUpdatedAt,
      })
      .from(drivers)
      .innerJoin(orders, eq(orders.id, orderId))
      .innerJoin(dispensaries, eq(dispensaries.id, orders.dispensaryId))
      .where(eq(drivers.id, id))
      .limit(1);
    if (row === undefined) return null;
    return { withinRadius: row.withinRadius, locationUpdatedAt: row.locationUpdatedAt };
  }

  /**
   * Patch `currentLocation` + `currentLocationUpdatedAt` for one driver.
   *
   * `recordedAt` is the timestamp the *event* claims — when omitted, the
   * wall clock is used (shift start/end, manual ops actions). The location
   * ingest worker passes the ping's `recordedAt` so the row reflects the
   * actual freshness of the location, not the latency it took to drain the
   * Redis Stream.
   *
   * Out-of-order writes are dropped via a `WHERE` guard rather than an
   * application-side compare-and-swap loop. At-least-once delivery on the
   * realtime stream means the worker can re-process an entry that was
   * already applied (claim recovery > recoverIdleMs) — in that case the
   * write must be a no-op so a stale point does not overwrite a fresher
   * one. The guard is `current_location_updated_at IS NULL OR
   * current_location_updated_at < recordedAt`; equal timestamps lose the
   * tie because the existing row's data is at least as good.
   */
  async updateLocation(id: string, location: GeoPoint, recordedAt?: Date): Promise<void> {
    const now = new Date();
    const stamp = recordedAt ?? now;
    await this.db
      .update(drivers)
      .set({
        currentLocation: pointToSql(location),
        currentLocationUpdatedAt: stamp,
        updatedAt: now,
      })
      .where(
        and(
          eq(drivers.id, id),
          or(isNull(drivers.currentLocationUpdatedAt), lt(drivers.currentLocationUpdatedAt, stamp)),
        ),
      );
  }

  async incrementDeliveryCount(id: string): Promise<void> {
    await this.db
      .update(drivers)
      .set({ totalDeliveries: sql`${drivers.totalDeliveries} + 1`, updatedAt: new Date() })
      .where(eq(drivers.id, id));
  }

  /**
   * Fold one post-delivery rating into the running driver aggregate. Keyed
   * on `user_id` because `orders.driver_id` references the *user* row (the
   * driver's identity), not `drivers.id` — the aggregate lives on the
   * matching drivers row. The new average is computed on the row itself in
   * a single UPDATE — `newAvg = (avg * count + rating) / (count + 1)` —
   * never read-modify-written in JS, so concurrent ratings for the same
   * driver serialise on the row lock and no increment is lost. Arithmetic
   * runs in Postgres `numeric` (rating_avg is `NUMERIC(3,2)`, count is
   * `integer`) with `round(…, 2)` pinning the stored scale — no float math.
   * Feeds `drivers.rating_avg`/`rating_count`, the confidence-weighted
   * quality term in the dispatch scorer. Callers must scope this to one
   * rating per order (the `rated_at` one-shot guard) so no rating is folded
   * twice. A driver_id with no matching drivers row is a no-op (0 rows).
   */
  async applyRatingByUserId(userId: string, rating: number): Promise<void> {
    await this.db
      .update(drivers)
      .set({
        ratingAvg: sql`round((coalesce(${drivers.ratingAvg}, 0) * ${drivers.ratingCount} + ${rating}) / (${drivers.ratingCount} + 1), 2)`,
        ratingCount: sql`${drivers.ratingCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(drivers.userId, userId));
  }

  /**
   * Find online drivers within `maxRadiusMeters` of the dispensary,
   * with their beeline distance and last-delivery timestamp attached.
   * Used by the dispatch worker — the worker hands the rows straight
   * to `@dankdash/dispatch`'s scoring layer.
   *
   * Eligibility filter (in addition to radius):
   *   - `current_status = 'online'` (not offline, on_break, unavailable)
   *   - `current_order_id IS NULL` (not already mid-delivery)
   *   - has a `current_location` set (cannot route a driver we cannot find)
   *   - insurance on file and not lapsed (audit L-2): `insurance_expires_at`
   *     is a policy calendar date, in force through the end of that day in
   *     America/Chicago, so it is compared with `now`'s Chicago date, the
   *     same rule `assertInsuranceCurrent` applies at shift start, accept
   *     and claim. Without this, a driver whose policy lapsed mid-shift kept
   *     receiving offers that accept then always refused, burning attempts
   *     toward `dispatch_failed`.
   *
   * Distance uses `ST_Distance` on the geography type — returned in
   * meters, no projection conversion needed. The radius filter is
   * `ST_DWithin` so PostgreSQL can use the GiST index on
   * `drivers.current_location` instead of computing distance for every
   * online driver.
   *
   * `lastDeliveryAt` is a correlated subquery against `orders` —
   * cheaper than a LEFT JOIN + GROUP BY at the candidate-pool sizes
   * we expect (dozens of drivers per dispensary). If we ever scale to
   * thousands of drivers per ping we should denormalise this onto
   * `drivers.last_delivery_at`, but that's a future-day problem.
   */
  async findDispatchCandidatesNearDispensary(
    dispensaryId: string,
    maxRadiusMeters: number,
    now: Date = new Date(),
  ): Promise<readonly DispatchCandidateRow[]> {
    const distanceSql = sql<string>`ST_Distance(${drivers.currentLocation}, ${dispensaries.location})`;
    const lastDeliveryAtSql = sql<Date | null>`(SELECT MAX(${orders.deliveredAt}) FROM ${orders} WHERE ${orders.driverId} = ${drivers.userId})`;

    const rows = await this.db
      .select({
        driverId: drivers.id,
        distanceMeters: distanceSql,
        ratingAvg: drivers.ratingAvg,
        ratingCount: drivers.ratingCount,
        lastDeliveryAt: lastDeliveryAtSql,
      })
      .from(drivers)
      .innerJoin(dispensaries, eq(dispensaries.id, dispensaryId))
      .where(
        and(
          eq(drivers.currentStatus, 'online'),
          isNull(drivers.currentOrderId),
          sql`${drivers.currentLocation} IS NOT NULL`,
          sql`ST_DWithin(${drivers.currentLocation}, ${dispensaries.location}, ${maxRadiusMeters})`,
          sql`${drivers.insuranceExpiresAt} IS NOT NULL`,
          sql`${drivers.insuranceExpiresAt} >= (${now.toISOString()}::timestamptz AT TIME ZONE ${BUSINESS_TIME_ZONE})::date`,
        ),
      );

    return rows.map((row) => ({
      driverId: row.driverId,
      // Drizzle returns geography distances as `string` (Postgres NUMERIC).
      // Coerce here so the scorer never sees a string masquerading as a
      // number — JavaScript would happily compare them and silently bias
      // the rank.
      distanceMeters: Number(row.distanceMeters),
      ratingAvg: row.ratingAvg === null ? null : Number(row.ratingAvg),
      ratingCount: row.ratingCount,
      lastDeliveryAt: row.lastDeliveryAt,
    }));
  }
}

export class DriverShiftsRepository extends BaseRepository {
  async findActiveForDriver(driverId: string): Promise<DriverShift | null> {
    const [row] = await this.db
      .select(SHIFT_COLUMNS)
      .from(driverShifts)
      .where(and(eq(driverShifts.driverId, driverId), isNull(driverShifts.endedAt)))
      .orderBy(desc(driverShifts.startedAt))
      .limit(1);
    return row === undefined ? null : inflateShift(row);
  }

  async listForDriver(driverId: string, limit = 50): Promise<readonly DriverShift[]> {
    const rows = await this.db
      .select(SHIFT_COLUMNS)
      .from(driverShifts)
      .where(eq(driverShifts.driverId, driverId))
      .orderBy(desc(driverShifts.startedAt))
      .limit(limit);
    return rows.map((row) => inflateShift(row));
  }

  async start(
    driverId: string,
    startingLocation: GeoPoint,
    startedAt = new Date(),
  ): Promise<DriverShift> {
    const id = newId();
    const [inserted] = await this.db
      .insert(driverShifts)
      .values({
        id,
        driverId,
        startedAt,
        startingLocation: pointToSql(startingLocation) as unknown as never,
      } satisfies NewDriverShift)
      .returning({ id: driverShifts.id });
    if (inserted === undefined) throw new RepositoryError('driver_shifts insert returned no row');
    const row = await this.findById(inserted.id);
    if (row === null)
      throw new RepositoryError(`driver_shifts ${inserted.id} disappeared after insert`);
    return row;
  }

  async end(
    id: string,
    endingLocation: GeoPoint,
    endedAt = new Date(),
  ): Promise<DriverShift | null> {
    const [updated] = await this.db
      .update(driverShifts)
      .set({
        endedAt,
        endingLocation: pointToSql(endingLocation),
      })
      .where(eq(driverShifts.id, id))
      .returning({ id: driverShifts.id });
    if (updated === undefined) return null;
    return this.findById(updated.id);
  }

  async findById(id: string): Promise<DriverShift | null> {
    const [row] = await this.db
      .select(SHIFT_COLUMNS)
      .from(driverShifts)
      .where(eq(driverShifts.id, id))
      .limit(1);
    return row === undefined ? null : inflateShift(row);
  }

  async recordDelivery(id: string, earningsCents: number): Promise<void> {
    await this.db
      .update(driverShifts)
      .set({
        totalDeliveries: sql`${driverShifts.totalDeliveries} + 1`,
        totalEarningsCents: sql`${driverShifts.totalEarningsCents} + ${earningsCents}`,
      })
      .where(eq(driverShifts.id, id));
  }

  /**
   * Open shifts whose driver has gone quiet past the inactivity threshold and
   * is NOT mid-delivery — the candidate set for the auto-expiry cron. The
   * staleness clock is `COALESCE(current_location_updated_at, started_at)`
   * (see {@link isDriverShiftStale}); a shift is excluded the moment the
   * driver is on an active delivery (`current_order_id` set, or an
   * `en_route_*` status) so a delivering driver is never auto-ended.
   *
   * Read-only and lock-free — the returned rows are candidates only; the
   * per-shift close in {@link expireStaleShift} re-checks under a row lock so
   * a driver who pings between this scan and the close is not ended.
   */
  async findStaleOpenShifts(
    now: Date,
    thresholdMs: number = STALE_SHIFT_INACTIVITY_MS,
    limit = 500,
  ): Promise<readonly StaleOpenShift[]> {
    // Pass the threshold as an explicitly-cast timestamptz literal: the left
    // side is a raw COALESCE expression (not a typed column), so drizzle can't
    // infer the bind type and postgres.js would choke on a bare Date param.
    const thresholdIso = new Date(now.getTime() - thresholdMs).toISOString();
    const rows = await this.db
      .select({ shiftId: driverShifts.id, driverId: driverShifts.driverId })
      .from(driverShifts)
      .innerJoin(drivers, eq(drivers.id, driverShifts.driverId))
      .where(
        and(
          isNull(driverShifts.endedAt),
          isNull(drivers.currentOrderId),
          notInArray(drivers.currentStatus, [...ACTIVE_DELIVERY_STATUSES]),
          sql`COALESCE(${drivers.currentLocationUpdatedAt}, ${driverShifts.startedAt}) < ${thresholdIso}::timestamptz`,
        ),
      )
      .orderBy(asc(driverShifts.startedAt))
      .limit(limit);
    return rows;
  }

  /**
   * Atomically close one stale shift and drop its driver back to `offline`,
   * re-validating staleness + delivery-freedom under a `FOR UPDATE` lock so
   * the close is safe against a racing location ping, delivery claim, or a
   * concurrent API `shift/start` self-heal. Returns `null` (a benign no-op)
   * whenever the shift healed itself in the interval since {@link
   * findStaleOpenShifts} listed it.
   *
   * `ending_location` is deliberately left null: an abandoned shift has no
   * fresh ending fix to record, and the last known position is already on the
   * `drivers` row + location history.
   */
  async expireStaleShift(
    shiftId: string,
    now: Date,
    thresholdMs: number = STALE_SHIFT_INACTIVITY_MS,
  ): Promise<ExpiredStaleShift | null> {
    return this.db.transaction(async (tx) => {
      const [locked] = await tx
        .select({
          driverId: driverShifts.driverId,
          startedAt: driverShifts.startedAt,
          currentStatus: drivers.currentStatus,
          currentOrderId: drivers.currentOrderId,
          currentLocationUpdatedAt: drivers.currentLocationUpdatedAt,
        })
        .from(driverShifts)
        .innerJoin(drivers, eq(drivers.id, driverShifts.driverId))
        .where(and(eq(driverShifts.id, shiftId), isNull(driverShifts.endedAt)))
        .for('update')
        .limit(1);

      // Shift already closed (API self-heal, or a prior tick) — nothing to do.
      if (locked === undefined) return null;

      // Driver picked up a delivery between the scan and this lock — never
      // auto-end a delivering driver.
      if (
        locked.currentOrderId !== null ||
        ACTIVE_DELIVERY_STATUSES.includes(locked.currentStatus)
      ) {
        return null;
      }

      // Driver pinged in the interval and is no longer stale.
      if (
        !isDriverShiftStale(
          {
            startedAt: locked.startedAt,
            currentLocationUpdatedAt: locked.currentLocationUpdatedAt,
          },
          now,
          thresholdMs,
        )
      ) {
        return null;
      }

      await tx.update(driverShifts).set({ endedAt: now }).where(eq(driverShifts.id, shiftId));
      await tx
        .update(drivers)
        .set({ currentStatus: 'offline', lastStatusChangeAt: now, updatedAt: now })
        .where(eq(drivers.id, locked.driverId));

      return { shiftId, driverId: locked.driverId };
    });
  }
}

/**
 * Append-only repository — `driver_location_history` is the hottest write
 * path in the system (location pings ~every 5s per active driver) and is
 * partitioned weekly. No updates or deletes; reads paginate by `recorded_at`.
 */
export class DriverLocationHistoryRepository extends BaseRepository {
  async record(
    input: Omit<NewDriverLocationHistoryRow, 'id' | 'location'> & {
      readonly location: GeoPoint;
    },
  ): Promise<void> {
    const { location, ...rest } = input;
    await this.db.insert(driverLocationHistory).values({
      ...rest,
      location: pointToSql(location),
    });
  }

  async recordBatch(
    inputs: readonly (Omit<NewDriverLocationHistoryRow, 'id' | 'location'> & {
      readonly location: GeoPoint;
    })[],
  ): Promise<void> {
    if (inputs.length === 0) return;
    const values = inputs.map(({ location, ...rest }) => ({
      ...rest,
      location: pointToSql(location) as unknown as never,
    }));
    await this.db.insert(driverLocationHistory).values(values);
  }

  /**
   * Persists a batch of stream-sourced pings idempotently, in one
   * transaction with the matching `drivers.current_location` updates
   * (audit L-5):
   *
   *   - history rows carry `ingest_key` (the stream entry id); a replayed
   *     entry hits `dlh_ingest_key_unique (ingest_key, recorded_at)` and is
   *     skipped instead of duplicating the trail point.
   *   - each driver's current location moves only forward in time
   *     (`current_location_updated_at < $stamp`), so a stale replay cannot
   *     overwrite a fresher fix.
   *
   * Either both land or neither does. Returns the number of history rows
   * actually inserted.
   */
  async recordIngestBatch(
    inputs: readonly (Omit<NewDriverLocationHistoryRow, 'id' | 'location' | 'ingestKey'> & {
      readonly location: GeoPoint;
      readonly ingestKey: string;
    })[],
    currentLocations: readonly {
      readonly driverId: string;
      readonly location: GeoPoint;
      readonly recordedAt: Date;
    }[],
  ): Promise<number> {
    if (inputs.length === 0 && currentLocations.length === 0) return 0;
    return this.db.transaction(async (tx) => {
      let inserted = 0;
      if (inputs.length > 0) {
        const values = inputs.map(({ location, ...rest }) => ({
          ...rest,
          location: pointToSql(location) as unknown as never,
        }));
        const rows = await tx
          .insert(driverLocationHistory)
          .values(values)
          .onConflictDoNothing({
            target: [driverLocationHistory.ingestKey, driverLocationHistory.recordedAt],
          })
          .returning({ id: driverLocationHistory.id });
        inserted = rows.length;
      }
      const now = new Date();
      for (const current of currentLocations) {
        await tx
          .update(drivers)
          .set({
            currentLocation: pointToSql(current.location),
            currentLocationUpdatedAt: current.recordedAt,
            updatedAt: now,
          })
          .where(
            and(
              eq(drivers.id, current.driverId),
              or(
                isNull(drivers.currentLocationUpdatedAt),
                lt(drivers.currentLocationUpdatedAt, current.recordedAt),
              ),
            ),
          );
      }
      return inserted;
    });
  }

  async latestForOrder(orderId: string, limit = 200): Promise<readonly DriverLocationHistoryRow[]> {
    const rows = await this.db
      .select(LOCATION_HISTORY_COLUMNS)
      .from(driverLocationHistory)
      .where(eq(driverLocationHistory.orderId, orderId))
      .orderBy(desc(driverLocationHistory.recordedAt))
      .limit(limit);
    return rows.map((row) => inflateLocationHistory(row));
  }
}

export class DispatchOffersRepository extends BaseRepository {
  async findById(id: string): Promise<DispatchOffer | null> {
    const [row] = await this.db
      .select()
      .from(dispatchOffers)
      .where(eq(dispatchOffers.id, id))
      .limit(1);
    return row ?? null;
  }

  /**
   * `SELECT … FOR UPDATE` on a dispatch_offers row. Must run inside a
   * transaction. Used by the driver accept/decline path so a second
   * concurrent accept on the same offer blocks behind the lock and
   * fails the "already responded" status check after the first wins.
   *
   * `respond()`'s atomic `WHERE status = 'offered'` already serialises
   * accept races at the SQL level — the FOR UPDATE here is additional
   * defence so the entire accept flow (offer validate + driver lock +
   * order transition) sees a stable offer snapshot for the lifetime of
   * the tx.
   */
  async findByIdForUpdate(id: string): Promise<DispatchOffer | null> {
    const [row] = await this.db
      .select()
      .from(dispatchOffers)
      .where(eq(dispatchOffers.id, id))
      .for('update')
      .limit(1);
    return row ?? null;
  }

  async listActiveForDriver(driverId: string, now: Date): Promise<readonly DispatchOffer[]> {
    return this.db
      .select()
      .from(dispatchOffers)
      .where(
        and(
          eq(dispatchOffers.driverId, driverId),
          eq(dispatchOffers.status, 'offered'),
          gt(dispatchOffers.expiresAt, now),
        ),
      )
      .orderBy(desc(dispatchOffers.offeredAt));
  }

  /**
   * Open-pool delivery board for one online driver. Returns every order
   * parked in `awaiting_driver` whose dispensary lies within
   * `maxRadiusMeters` of the driver's current location — the claimable
   * pool, not a per-driver `dispatch_offers` targeting. First-come claim
   * happens in the API service via `OrderTransitionService` (the machine
   * guard makes a second claimer's DRIVER_ASSIGNED fail), so this read
   * is intentionally lock-free: a stale row self-heals on the next poll
   * or surfaces as a 409 at claim time.
   *
   * Geometry:
   *   - pickup = `dispensaries.location` (geography) → `ST_Y/ST_X` of its
   *     `::geometry` cast give lat/lng.
   *   - dropoff = the order's `delivery_address_snapshot.location`
   *     GeoJSON `[lng, lat]` (written by checkout's `serializeAddress`),
   *     pulled out of the JSONB and cast to float8.
   *   - distance = beeline driver→dispensary via `ST_Distance` (meters,
   *     geography). `ST_DWithin` does the radius filter so the GiST index
   *     on `drivers.current_location` carries the scan.
   *
   * `driverId` is the `drivers.id` PK (matches `DriverContext.driverId`).
   * Nearest pickup first so the dasher map can lead with the closest job.
   */
  async listAvailableDeliveries(
    driverId: string,
    maxRadiusMeters: number,
  ): Promise<readonly AvailableDeliveryRow[]> {
    const distanceSql = sql<string>`ST_Distance(${drivers.currentLocation}, ${dispensaries.location})`;
    const pickupLatSql = sql<number>`ST_Y(${dispensaries.location}::geometry)`;
    const pickupLngSql = sql<number>`ST_X(${dispensaries.location}::geometry)`;
    const dropoffLngSql = sql<
      number | null
    >`(${orders.deliveryAddressSnapshot}->'location'->'coordinates'->>0)::float8`;
    const dropoffLatSql = sql<
      number | null
    >`(${orders.deliveryAddressSnapshot}->'location'->'coordinates'->>1)::float8`;
    const pickupNameSql = sql<string>`COALESCE(${dispensaries.dba}, ${dispensaries.legalName})`;

    const rows = await this.db
      .select({
        orderId: orders.id,
        shortCode: orders.shortCode,
        dispensaryId: orders.dispensaryId,
        pickupName: pickupNameSql,
        pickupLat: pickupLatSql,
        pickupLng: pickupLngSql,
        dropoffLat: dropoffLatSql,
        dropoffLng: dropoffLngSql,
        tipCents: orders.driverTipCents,
        totalCents: orders.totalCents,
        distanceMeters: distanceSql,
        awaitingDriverAt: orders.awaitingDriverAt,
      })
      .from(orders)
      .innerJoin(dispensaries, eq(dispensaries.id, orders.dispensaryId))
      .innerJoin(drivers, eq(drivers.id, driverId))
      .where(
        and(
          eq(orders.status, 'awaiting_driver'),
          isNull(orders.driverId),
          sql`${drivers.currentLocation} IS NOT NULL`,
          sql`ST_DWithin(${drivers.currentLocation}, ${dispensaries.location}, ${maxRadiusMeters})`,
        ),
      )
      .orderBy(asc(distanceSql));

    return rows
      .filter(
        (row): row is typeof row & { dropoffLat: number; dropoffLng: number } =>
          row.dropoffLat !== null && row.dropoffLng !== null,
      )
      .map((row) => ({
        orderId: row.orderId,
        shortCode: row.shortCode,
        dispensaryId: row.dispensaryId,
        pickupName: row.pickupName,
        // ST_Y/ST_X and the `::float8`-cast dropoff coords come back as
        // JS numbers (pg parses float8/OID 701 as Number). `ST_Distance`
        // returns a NUMERIC (OID 1700) which pg surfaces as a string, so
        // only that one needs an explicit coercion.
        pickupLat: row.pickupLat,
        pickupLng: row.pickupLng,
        dropoffLat: row.dropoffLat,
        dropoffLng: row.dropoffLng,
        tipCents: row.tipCents,
        totalCents: row.totalCents,
        distanceMeters: Number(row.distanceMeters),
        awaitingDriverAt: row.awaitingDriverAt,
      }));
  }

  async listForOrder(orderId: string): Promise<readonly DispatchOffer[]> {
    return this.db
      .select()
      .from(dispatchOffers)
      .where(eq(dispatchOffers.orderId, orderId))
      .orderBy(desc(dispatchOffers.offeredAt));
  }

  async create(
    input: Omit<NewDispatchOffer, 'id'> & { readonly id?: string },
  ): Promise<DispatchOffer> {
    const [row] = await this.db
      .insert(dispatchOffers)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('dispatch_offers insert returned no row');
    return row;
  }

  /**
   * Issue the order's next live offer (audit L-19). In one transaction:
   * first flip any of this order's `offered` rows whose `expires_at` has
   * already passed to `expired`, then insert the new `offered` row.
   *
   * The dispatch orchestrator treats an `offered` row past its expiry as
   * dead and picks the next driver, but the row keeps `status = 'offered'`
   * until the 10s offer-expiry job flips it. Without the inline flip the
   * new INSERT would hit `dispatch_offers_one_live_per_order_uq` and the
   * rotation would stall until that job ran (or for good, if it stalled).
   * A still-unexpired `offered` row is left alone, so a racing second tick
   * still gets the unique violation.
   *
   * Returns the new offer plus the rows it expired, so the caller can fan
   * `offer:expired` to those drivers exactly like the expiry job does.
   */
  async createLiveOffer(
    input: Omit<NewDispatchOffer, 'id' | 'status'> & { readonly id?: string },
    now: Date,
  ): Promise<{ readonly offer: DispatchOffer; readonly expired: readonly ExpiredOffer[] }> {
    return this.db.transaction(async (tx) => {
      const expired = await tx
        .update(dispatchOffers)
        .set({ status: 'expired', respondedAt: now })
        .where(
          and(
            eq(dispatchOffers.orderId, input.orderId),
            eq(dispatchOffers.status, 'offered'),
            lte(dispatchOffers.expiresAt, now),
          ),
        )
        .returning({
          id: dispatchOffers.id,
          orderId: dispatchOffers.orderId,
          driverId: dispatchOffers.driverId,
        });
      const [offer] = await tx
        .insert(dispatchOffers)
        .values({ ...input, id: input.id ?? newId(), status: 'offered' })
        .returning();
      if (offer === undefined) {
        throw new RepositoryError('dispatch_offers insert returned no row');
      }
      return { offer, expired };
    });
  }

  async respond(
    id: string,
    status: Exclude<OfferStatus, 'offered'>,
    respondedAt: Date,
    declineReason?: string,
  ): Promise<DispatchOffer | null> {
    const [row] = await this.db
      .update(dispatchOffers)
      .set({ status, respondedAt, declineReason: declineReason ?? null })
      .where(and(eq(dispatchOffers.id, id), eq(dispatchOffers.status, 'offered')))
      .returning();
    return row ?? null;
  }

  /**
   * Flip a driver's `accepted` offer back out of `accepted` when they
   * cancel the delivery before pickup (DRIVER_CANCELED). The dispatch
   * orchestrator treats any `accepted` history row as "attempt done,
   * never re-offer" — leaving the row in place would strand the order
   * in `awaiting_driver` forever. The DB enum has no 'canceled' value,
   * so we reuse 'declined': it carries the same re-offer semantics
   * (this driver is excluded from the retry round) and the
   * `decline_reason` distinguishes a post-accept bail from a plain
   * decline for ops. Conditional on `status = 'accepted'` so a racing
   * second cancel is a no-op (returns null).
   */
  async releaseAcceptedForOrder(
    orderId: string,
    driverId: string,
    now: Date,
    reason: string,
  ): Promise<DispatchOffer | null> {
    const [row] = await this.db
      .update(dispatchOffers)
      .set({ status: 'declined', respondedAt: now, declineReason: reason })
      .where(
        and(
          eq(dispatchOffers.orderId, orderId),
          eq(dispatchOffers.driverId, driverId),
          eq(dispatchOffers.status, 'accepted'),
        ),
      )
      .returning();
    return row ?? null;
  }

  /**
   * Bulk-expire offers whose `expires_at` has passed without a response. Run
   * by a scheduled job — returns the expired rows (id + order + driver) so
   * the caller can fan an `offer:expired` realtime event to each affected
   * driver; `rows.length` is the count for telemetry.
   */
  async expireStale(now: Date): Promise<readonly ExpiredOffer[]> {
    return this.db
      .update(dispatchOffers)
      .set({ status: 'expired', respondedAt: now })
      .where(and(eq(dispatchOffers.status, 'offered'), lte(dispatchOffers.expiresAt, now)))
      .returning({
        id: dispatchOffers.id,
        orderId: dispatchOffers.orderId,
        driverId: dispatchOffers.driverId,
      });
  }

  /**
   * When one offer for an order is accepted, every other still-`offered`
   * sibling on the same order is effectively dead — the driver who would
   * have responded to them has lost the race. Flip them to `expired` so:
   *   - the partial index `dispatch_offers_active_idx` (status='offered')
   *     drops them immediately
   *   - the driver's app stops showing them in "my live offers"
   *   - the audit row carries `respondedAt = now` (the timestamp at which
   *     they were superseded), not the eventual cron expiry
   *
   * The DB enum doesn't carry a 'superseded' value, so we reuse 'expired'.
   * Callers that need to distinguish "timed out" from "lost race" can
   * inspect `responded_at` vs. `expires_at`: if `responded_at < expires_at`
   * the row was cancelled early, otherwise it timed out.
   */
  async expireOtherActiveForOrder(
    orderId: string,
    keepOfferId: string,
    now: Date,
  ): Promise<number> {
    const rows = await this.db
      .update(dispatchOffers)
      .set({ status: 'expired', respondedAt: now })
      .where(
        and(
          eq(dispatchOffers.orderId, orderId),
          eq(dispatchOffers.status, 'offered'),
          sql`${dispatchOffers.id} <> ${keepOfferId}`,
        ),
      )
      .returning({ id: dispatchOffers.id });
    return rows.length;
  }

  /**
   * Expire every still-`offered` row for an order — the open-pool claim
   * path's analogue of {@link expireOtherActiveForOrder}. A pool claim
   * has no winning `dispatch_offers` row to keep (the order is claimed
   * straight off the `awaiting_driver` board, not off a targeted offer),
   * so when the open-pool flag and legacy targeting briefly co-exist,
   * any stray offers a prior worker tick left behind must all die when
   * the order is claimed. Returns the count expired for telemetry.
   */
  async expireAllActiveForOrder(orderId: string, now: Date): Promise<number> {
    const rows = await this.db
      .update(dispatchOffers)
      .set({ status: 'expired', respondedAt: now })
      .where(and(eq(dispatchOffers.orderId, orderId), eq(dispatchOffers.status, 'offered')))
      .returning({ id: dispatchOffers.id });
    return rows.length;
  }
}
