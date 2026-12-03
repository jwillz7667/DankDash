/**
 * Driver-lifecycle remediation (audit 2026-12-02 C-1, H-12, L-1, M-24) at
 * the repository + migration layer, against real Postgres:
 *
 *   - `DriversRepository.releaseFromOrder` clears the assignment and
 *     returns the driver to a dispatchable status in one conditional
 *     UPDATE, and refuses (no-op) when the driver no longer holds the
 *     order.
 *   - `DriversRepository.claimProximity` reports ST_DWithin + location
 *     freshness for an open-pool claim.
 *   - `OrderInventoryRestorationsRepository.restoreForOrder` puts stock
 *     back exactly once per order.
 *   - `AgeVerificationsRepository.countFailedForOrder` counts only failed
 *     rows for the order + context.
 *   - `AgeVerificationsRepository.recordDecision` rewrites a non-final
 *     (resubmission / expired) row with the session's final decision and
 *     never rewrites a final row (C-4).
 *   - The 0030 data repairs: drivers wedged on terminal orders are released
 *     (C-1); accounts promoted to `driver` while still pending go back to
 *     `customer` (L-3).
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AgeVerificationsRepository,
  DriversRepository,
  OrderInventoryRestorationsRepository,
  OrdersRepository,
  newId,
  stableUuid,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const ALICE = stableUuid('user', 'customer-1');
const MPLS = stableUuid('dispensary', 'mpls');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');
const DRIVER_1 = stableUuid('driver', 'driver-record-1');
const DRIVER_1_USER = stableUuid('user', 'driver-1');
const DRIVER_2 = stableUuid('driver', 'driver-record-2');
const LISTING = stableUuid('listing', 'mpls-p-flower-bg-2');

async function insertOrder(status: string, driverUserId: string | null = null): Promise<string> {
  const pool = getPool();
  const id = newId();
  const shortCode = `D${String(Math.floor(Math.random() * 100_000)).padStart(5, '0')}`;
  await pool.sql`
    INSERT INTO orders (
      id, short_code, user_id, dispensary_id, delivery_address_id, driver_id,
      status, subtotal_cents, cannabis_tax_cents, sales_tax_cents,
      delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    )
    VALUES (
      ${id}, ${shortCode}, ${ALICE}, ${MPLS}, ${ADDR_ALICE}, ${driverUserId},
      ${status}::order_status, 1000, 100, 100, 0, 1200,
      '{}'::jsonb, '{}'::jsonb
    )
  `;
  return id;
}

async function driverRow(
  id: string,
): Promise<{ current_order_id: string | null; current_status: string }> {
  const [row] = await getPool().sql<{ current_order_id: string | null; current_status: string }[]>`
    SELECT current_order_id, current_status FROM drivers WHERE id = ${id}
  `;
  if (row === undefined) throw new TypeError(`driver ${id} missing`);
  return row;
}

async function quantityOf(listingId: string): Promise<number> {
  const [row] = await getPool().sql<{ quantity_available: number }[]>`
    SELECT quantity_available FROM dispensary_listings WHERE id = ${listingId}
  `;
  if (row === undefined) throw new TypeError(`listing ${listingId} missing`);
  return row.quantity_available;
}

describe('driver lifecycle repositories', () => {
  beforeEach(async () => {
    await seedDefault();
  }, 60_000);

  describe('DriversRepository.releaseFromOrder', () => {
    it('clears current_order_id and sets the status in one conditional update', async () => {
      const pool = getPool();
      const repo = new DriversRepository(pool.db);
      const orderId = await insertOrder('id_scan_passed', DRIVER_1_USER);
      await repo.setCurrentOrder(DRIVER_1, orderId);
      await repo.setStatus(DRIVER_1, 'en_route_dropoff');

      expect(await repo.releaseFromOrder(DRIVER_1, orderId)).toBe(true);
      expect(await driverRow(DRIVER_1)).toEqual({
        current_order_id: null,
        current_status: 'online',
      });
    });

    it('is a no-op when the driver no longer holds that order', async () => {
      const pool = getPool();
      const repo = new DriversRepository(pool.db);
      const stale = await insertOrder('delivered', DRIVER_1_USER);
      const current = await insertOrder('en_route_pickup', DRIVER_1_USER);
      await repo.setCurrentOrder(DRIVER_1, current);
      await repo.setStatus(DRIVER_1, 'en_route_pickup');

      expect(await repo.releaseFromOrder(DRIVER_1, stale)).toBe(false);
      expect(await driverRow(DRIVER_1)).toEqual({
        current_order_id: current,
        current_status: 'en_route_pickup',
      });
    });
  });

  describe('DriversRepository.claimProximity', () => {
    it('reports in-range + freshness against the order dispensary', async () => {
      const pool = getPool();
      const repo = new DriversRepository(pool.db);
      const orderId = await insertOrder('awaiting_driver');
      const [disp] = await pool.sql<{ lng: number; lat: number }[]>`
        SELECT ST_X(location::geometry) AS lng, ST_Y(location::geometry) AS lat
        FROM dispensaries WHERE id = ${MPLS}
      `;
      const recordedAt = new Date('2026-06-01T12:00:00Z');
      await repo.updateLocation(
        DRIVER_1,
        { type: 'Point', coordinates: [disp!.lng + 0.001, disp!.lat] },
        recordedAt,
      );
      // ~2 degrees of longitude away: far outside a 10-mile radius.
      await repo.updateLocation(
        DRIVER_2,
        { type: 'Point', coordinates: [disp!.lng + 2, disp!.lat] },
        recordedAt,
      );

      const near = await repo.claimProximity(DRIVER_1, orderId, 16_093);
      expect(near).toEqual({ withinRadius: true, locationUpdatedAt: recordedAt });
      const far = await repo.claimProximity(DRIVER_2, orderId, 16_093);
      expect(far?.withinRadius).toBe(false);
    });

    it('treats a driver with no stored location as out of range, and a missing order as null', async () => {
      const repo = new DriversRepository(getPool().db);
      const orderId = await insertOrder('awaiting_driver');
      expect(await repo.claimProximity(DRIVER_1, orderId, 16_093)).toEqual({
        withinRadius: false,
        locationUpdatedAt: null,
      });
      expect(await repo.claimProximity(DRIVER_1, newId(), 16_093)).toBeNull();
    });
  });

  describe('DriversRepository.findDispatchCandidatesNearDispensary insurance filter (L-2)', () => {
    async function placeOnlineAtDispensary(driverId: string): Promise<void> {
      const pool = getPool();
      const repo = new DriversRepository(pool.db);
      const [disp] = await pool.sql<{ lng: number; lat: number }[]>`
        SELECT ST_X(location::geometry) AS lng, ST_Y(location::geometry) AS lat
        FROM dispensaries WHERE id = ${MPLS}
      `;
      await repo.updateLocation(
        driverId,
        { type: 'Point', coordinates: [disp!.lng + 0.001, disp!.lat] },
        new Date('2026-06-01T12:00:00Z'),
      );
      await repo.setStatus(driverId, 'online');
    }

    async function setInsurance(driverId: string, expiresAt: string | null): Promise<void> {
      await getPool().sql`
        UPDATE drivers SET insurance_expires_at = ${expiresAt}::date WHERE id = ${driverId}
      `;
    }

    it('drops drivers whose insurance is missing or lapsed in Chicago time', async () => {
      const repo = new DriversRepository(getPool().db);
      await placeOnlineAtDispensary(DRIVER_1);
      await placeOnlineAtDispensary(DRIVER_2);
      // 2026-06-02 01:30 UTC is still 2026-06-01 (20:30 CDT) in Minnesota.
      const now = new Date('2026-06-02T01:30:00Z');

      // Expires today local time: still in force (a UTC-date comparison
      // would already call it lapsed).
      await setInsurance(DRIVER_1, '2026-06-01');
      await setInsurance(DRIVER_2, null);
      let ids = (await repo.findDispatchCandidatesNearDispensary(MPLS, 16_093, now)).map(
        (c) => c.driverId,
      );
      expect(ids).toContain(DRIVER_1);
      expect(ids).not.toContain(DRIVER_2);

      // Expired the previous local day.
      await setInsurance(DRIVER_1, '2026-05-31');
      await setInsurance(DRIVER_2, '2026-06-30');
      ids = (await repo.findDispatchCandidatesNearDispensary(MPLS, 16_093, now)).map(
        (c) => c.driverId,
      );
      expect(ids).not.toContain(DRIVER_1);
      expect(ids).toContain(DRIVER_2);

      // Next local day: the policy that ran through 2026-06-01 has lapsed.
      await setInsurance(DRIVER_1, '2026-06-01');
      ids = (
        await repo.findDispatchCandidatesNearDispensary(
          MPLS,
          16_093,
          new Date('2026-06-02T05:30:00Z'),
        )
      ).map((c) => c.driverId);
      expect(ids).not.toContain(DRIVER_1);
    });
  });

  describe('OrderInventoryRestorationsRepository.restoreForOrder', () => {
    async function insertOrderWithLine(): Promise<string> {
      const pool = getPool();
      const orderId = await insertOrder('accepted');
      await pool.sql`
        INSERT INTO order_items (order_id, listing_id, product_snapshot, quantity,
                                 unit_price_cents, line_subtotal_cents, thc_mg_total,
                                 cannabis_tax_cents, sales_tax_cents)
        VALUES (${orderId}, ${LISTING}, '{}'::jsonb, 3, 1000, 3000, '0', 0, 0)
      `;
      return orderId;
    }

    it('restores each line once, and a second call is a no-op', async () => {
      const pool = getPool();
      const orderId = await insertOrderWithLine();
      const before = await quantityOf(LISTING);
      // A non-restoring transition, so the ledger is still empty and the
      // restore has an order_events row to tag.
      await new OrdersRepository(pool.db).applyTransition(orderId, () => ({
        toStatus: 'prepping',
        eventType: 'VENDOR_PREPPING',
        actorRole: 'vendor',
      }));

      const repo = new OrderInventoryRestorationsRepository(pool.db);
      expect(await repo.restoreForOrder(orderId, 'canceled')).toBe(true);
      expect(await quantityOf(LISTING)).toBe(before + 3);
      expect(await repo.restoreForOrder(orderId, 'canceled')).toBe(false);
      expect(await quantityOf(LISTING)).toBe(before + 3);
    });

    it('is a no-op after the in-transition restore already ran (no double restock)', async () => {
      const pool = getPool();
      const orderId = await insertOrderWithLine();
      const before = await quantityOf(LISTING);
      await new OrdersRepository(pool.db).applyTransition(orderId, () => ({
        toStatus: 'canceled',
        eventType: 'STORE_CANCEL',
        actorRole: 'vendor',
      }));
      // applyTransition restocks canceled orders itself (order-events M-13).
      expect(await quantityOf(LISTING)).toBe(before + 3);

      const repo = new OrderInventoryRestorationsRepository(pool.db);
      expect(await repo.restoreForOrder(orderId, 'canceled')).toBe(false);
      expect(await quantityOf(LISTING)).toBe(before + 3);
    });
  });

  describe('AgeVerificationsRepository.countFailedForOrder', () => {
    it('counts failed delivery_handoff rows for that order only', async () => {
      const pool = getPool();
      const repo = new AgeVerificationsRepository(pool.db);
      const orderId = await insertOrder('id_scan_failed', DRIVER_1_USER);
      const other = await insertOrder('id_scan_failed', DRIVER_1_USER);
      const base = {
        userId: ALICE,
        context: 'delivery_handoff' as const,
        provider: 'veriff',
        passedAt: null,
        failureReason: 'declined',
      };
      await repo.recordIdempotent({ ...base, orderId, providerSessionId: 'a', passed: false });
      await repo.recordIdempotent({ ...base, orderId, providerSessionId: 'b', passed: false });
      await repo.recordIdempotent({
        ...base,
        orderId,
        providerSessionId: 'c',
        passed: true,
        passedAt: new Date(),
        failureReason: null,
      });
      await repo.recordIdempotent({
        ...base,
        orderId: other,
        providerSessionId: 'd',
        passed: false,
      });

      expect(await repo.countFailedForOrder(orderId, 'delivery_handoff')).toBe(2);
      expect(await repo.countFailedForOrder(orderId, 'signup')).toBe(0);
    });
  });

  describe('AgeVerificationsRepository.recordDecision', () => {
    const base = {
      userId: ALICE,
      context: 'delivery_handoff' as const,
      provider: 'veriff',
    };

    it('overwrites a resubmission row with the final approval for the same session', async () => {
      const repo = new AgeVerificationsRepository(getPool().db);
      const orderId = await insertOrder('id_scan_pending', DRIVER_1_USER);
      const sessionId = `${orderId}-s1`;

      const first = await repo.recordDecision({
        ...base,
        orderId,
        providerSessionId: sessionId,
        passed: false,
        passedAt: null,
        failureReason: 'blurry_document',
        documentDobValue: null,
        decisionFinal: false,
      });
      expect(await repo.countFailedForOrder(orderId, 'delivery_handoff')).toBe(1);

      const passedAt = new Date('2026-06-01T18:00:00.000Z');
      const second = await repo.recordDecision({
        ...base,
        orderId,
        providerSessionId: sessionId,
        passed: true,
        passedAt,
        failureReason: null,
        documentDobValue: '1992-03-14',
        decisionFinal: true,
      });

      expect(second.id).toBe(first.id);
      expect(second).toMatchObject({
        passed: true,
        passedAt,
        failureReason: null,
        documentDobValue: '1992-03-14',
        decisionFinal: true,
      });
      expect(await repo.findByProviderSessionId('veriff', sessionId)).toMatchObject({
        passed: true,
        documentDobValue: '1992-03-14',
      });
      expect(await repo.countFailedForOrder(orderId, 'delivery_handoff')).toBe(0);
    });

    it('never rewrites a final row', async () => {
      const repo = new AgeVerificationsRepository(getPool().db);
      const orderId = await insertOrder('id_scan_failed', DRIVER_1_USER);
      const sessionId = `${orderId}-s1`;
      await repo.recordDecision({
        ...base,
        orderId,
        providerSessionId: sessionId,
        passed: false,
        passedAt: null,
        failureReason: 'face_mismatch',
        documentDobValue: null,
        decisionFinal: true,
      });

      const after = await repo.recordDecision({
        ...base,
        orderId,
        providerSessionId: sessionId,
        passed: true,
        passedAt: new Date(),
        failureReason: null,
        documentDobValue: '1992-03-14',
        decisionFinal: true,
      });

      expect(after).toMatchObject({
        passed: false,
        failureReason: 'face_mismatch',
        documentDobValue: null,
      });
      const [count] = await getPool().sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM age_verifications WHERE provider_session_id = ${sessionId}
      `;
      expect(count?.n).toBe(1);
    });

    it('rows written by the older insert path default to final', async () => {
      const repo = new AgeVerificationsRepository(getPool().db);
      const orderId = await insertOrder('id_scan_failed', DRIVER_1_USER);
      const row = await repo.recordIdempotent({
        ...base,
        orderId,
        providerSessionId: `${orderId}-legacy`,
        passed: false,
        passedAt: null,
        failureReason: 'declined',
      });
      expect(row.decisionFinal).toBe(true);
    });
  });

  describe('0030 premature driver promotion repair (L-3)', () => {
    it('returns pending applicants to customer and leaves activated drivers alone', async () => {
      const pool = getPool();
      const pendingUser = newId();
      await pool.sql`
        INSERT INTO users (id, email, password_hash, role, status)
        VALUES (${pendingUser}, ${`pending-${pendingUser}@example.com`}, 'x', 'driver', 'active')
      `;
      await pool.sql`
        INSERT INTO drivers (user_id, license_number_hash, vehicle_make, vehicle_model,
                             vehicle_year, vehicle_plate, vehicle_color)
        VALUES (${pendingUser}, ${Buffer.alloc(32, 7)}, 'Toyota', 'Prius', 2022, 'PEND-1', 'white')
      `;

      await pool.sql.unsafe(await migrationStatement('UPDATE "users"'));
      // Idempotent: a second run changes nothing.
      await pool.sql.unsafe(await migrationStatement('UPDATE "users"'));

      const roles = await pool.sql<{ id: string; role: string }[]>`
        SELECT id, role::text AS role FROM users WHERE id IN (${pendingUser}, ${DRIVER_1_USER})
      `;
      expect(Object.fromEntries(roles.map((r) => [r.id, r.role]))).toEqual({
        [pendingUser]: 'customer',
        [DRIVER_1_USER]: 'driver',
      });
    });
  });

  describe('0030 wedged-driver data repair', () => {
    it('releases drivers stuck on terminal orders and leaves active assignments alone', async () => {
      const pool = getPool();
      const repo = new DriversRepository(pool.db);
      const delivered = await insertOrder('delivered', DRIVER_1_USER);
      await repo.setCurrentOrder(DRIVER_1, delivered);
      await repo.setStatus(DRIVER_1, 'en_route_pickup');
      await pool.sql`
        INSERT INTO driver_shifts (driver_id, started_at) VALUES (${DRIVER_1}, now())
      `;
      const active = await insertOrder('en_route_dropoff', stableUuid('user', 'driver-2'));
      await repo.setCurrentOrder(DRIVER_2, active);
      await repo.setStatus(DRIVER_2, 'en_route_dropoff');
      const driver3 = stableUuid('driver', 'driver-record-3');
      await repo.setStatus(driver3, 'en_route_dropoff');

      await pool.sql.unsafe(await migrationStatement('UPDATE "drivers"'));

      expect(await driverRow(DRIVER_1)).toEqual({
        current_order_id: null,
        current_status: 'online',
      });
      expect(await driverRow(DRIVER_2)).toEqual({
        current_order_id: active,
        current_status: 'en_route_dropoff',
      });
      // No open shift: released to offline.
      expect(await driverRow(driver3)).toEqual({
        current_order_id: null,
        current_status: 'offline',
      });
    });
  });
});

/** A data-repair statement from the 0030 migration, re-run verbatim. */
async function migrationStatement(marker: string): Promise<string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = join(here, '../../src/migrations/0030_driver_lifecycle.sql');
  const statements = (await readFile(file, 'utf8')).split('--> statement-breakpoint');
  const repair = statements.find((s) => s.includes(marker));
  if (repair === undefined) throw new TypeError(`0030 statement "${marker}" not found`);
  return repair;
}
