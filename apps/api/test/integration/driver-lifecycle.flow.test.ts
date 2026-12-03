/**
 * Driver lifecycle remediation (audit 2026-12-02) end to end over HTTP
 * against real Postgres:
 *
 *   C-1  depart flips the driver to en_route_dropoff; delivery-confirm
 *        releases the driver (current_order_id NULL, status online) in the
 *        same transaction, so the next claim/accept/shift-end works.
 *   H-12 POST /v1/driver/orders/:id/return (DRIVER_RETURNED) frees the
 *        driver and restocks; POST /v1/vendor/orders/:id/cancel
 *        (STORE_CANCEL) cancels an accepted order and restocks once.
 *   H-4  delivery-confirm outside the dispensary sale window is refused
 *        with 422 COMPLIANCE_HOURS_VIOLATION; the order can then be
 *        returned from id_scan_passed.
 *   M-24 id-scan-session answers 409 ID_SCAN_ATTEMPTS_EXHAUSTED after 3
 *        failed verifications for the order, before calling Veriff. When
 *        the cap is reached by a resubmission (order still id_scan_pending)
 *        the scan is closed with ID_SCAN_FAILED, so the return route works.
 *   C-4  a signed Veriff webhook that approves an under-21 document fails
 *        the scan (id_scan_failed) and stores the document DOB; an approval
 *        after a resubmission on the same session overwrites the
 *        resubmission row with the pass and the DOB.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { AgeVerificationsRepository, newId, stableUuid } from '@dankdash/db';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTestApp } from '../helpers/build-app.js';
import {
  SEED_IDS,
  bearer,
  freezeToBusinessHours,
  getPool,
  resetRateLimit,
  restoreClock,
  seedFixtures,
  signTokenFor,
} from './setup.js';

const DRIVER_USER_ID = stableUuid('user', 'driver-1');
const DRIVER_ID = stableUuid('driver', 'driver-record-1');
const LISTING_ID = SEED_IDS.listing.mplsNorthernLights7g;
// The integration env's VERIFF_WEBHOOK_SECRET (test/helpers/env-setup.ts).
const VERIFF_SECRET = 'test';

const DROPOFF_SNAPSHOT = {
  line1: '123 Main St',
  line2: null,
  city: 'Minneapolis',
  region: 'MN',
  postalCode: '55401',
  location: { type: 'Point', coordinates: [-93.265, 44.978] },
  deliveryInstructions: null,
};

interface ErrorBody {
  readonly error: { readonly code: string };
}

describe('driver lifecycle remediation (C-1, H-12, H-4, M-24, C-4)', () => {
  let app: NestFastifyApplication;
  let driverToken: string;

  beforeAll(async () => {
    app = await buildTestApp();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    freezeToBusinessHours();
    resetRateLimit(app);
    await seedFixtures();
    driverToken = signTokenFor(app, { userId: DRIVER_USER_ID, role: 'driver' });
  });

  afterEach(() => {
    restoreClock();
  });

  it('depart sets the driver en_route_dropoff and delivery releases the driver (C-1)', async () => {
    const orderId = await seedOrder({ status: 'picked_up' });
    await assignDriver(orderId, 'en_route_pickup');

    const depart = await post(`/v1/driver/orders/${orderId}/depart`, { location: null });
    expect(depart.statusCode, depart.body).toBe(201);
    expect(await driverRow()).toMatchObject({
      current_order_id: orderId,
      current_status: 'en_route_dropoff',
    });

    // Walk to id_scan_passed out of band (the scan itself is covered below).
    await setOrder(orderId, 'id_scan_passed', { deliveryIdScanPassed: true });

    const delivered = await post(`/v1/driver/orders/${orderId}/delivery-confirm`, {
      location: null,
      notes: null,
    });
    expect(delivered.statusCode, delivered.body).toBe(201);
    expect(await statusOf(orderId)).toBe('delivered');
    expect(await driverRow()).toEqual({
      current_order_id: null,
      current_status: 'online',
      total_deliveries: 1,
    });

    // Released means usable again: the next open-pool claim succeeds.
    const next = await seedOrder({ status: 'awaiting_driver', driverId: null });
    await getPool().sql.unsafe(
      `UPDATE drivers
         SET current_location = (SELECT location FROM dispensaries WHERE id = $2::uuid),
             current_location_updated_at = $3::timestamptz
       WHERE id = $1::uuid`,
      // The app clock is frozen; stamp the fix on the same clock.
      [DRIVER_ID, SEED_IDS.dispensary.mpls, new Date().toISOString()],
    );
    const claim = await post(`/v1/driver/deliveries/${next}/claim`, {});
    expect(claim.statusCode, claim.body).toBe(200);
    expect(await driverRow()).toMatchObject({ current_order_id: next });
  });

  it('admin release recovers a driver wedged on a finished order, and refuses an active one (C-1)', async () => {
    const adminToken = signTokenFor(app, { userId: randomUUID(), role: 'admin' });
    const release = (): ReturnType<NestFastifyApplication['inject']> =>
      app.inject({
        method: 'POST',
        url: `/v1/admin/drivers/${DRIVER_ID}/release`,
        headers: { ...bearer(adminToken), 'content-type': 'application/json' },
        payload: { reason: 'wedged after delivery (pre-fix data)' },
      });

    const active = await seedOrder({ status: 'en_route_dropoff' });
    await assignDriver(active, 'en_route_dropoff');
    const refused = await release();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json<ErrorBody>().error.code).toBe('DRIVER_BUSY_WITH_ORDER');

    await getPool().sql.unsafe(`UPDATE orders SET status = 'delivered' WHERE id = $1::uuid`, [
      active,
    ]);
    const released = await release();
    expect(released.statusCode, released.body).toBe(200);
    expect(await driverRow()).toMatchObject({ current_order_id: null, current_status: 'online' });
  });

  it('claim re-checks range and location freshness; the board blurs the drop-off (L-1)', async () => {
    const orderId = await seedOrder({ status: 'awaiting_driver', driverId: null });
    await getPool().sql.unsafe(`UPDATE drivers SET current_status = 'online' WHERE id = $1::uuid`, [
      DRIVER_ID,
    ]);
    const placeDriver = async (lngOffset: number, ageSeconds: number): Promise<void> => {
      await getPool().sql.unsafe(
        `UPDATE drivers
           SET current_location = ST_SetSRID(ST_MakePoint(
                 ST_X(d.location::geometry) + $3, ST_Y(d.location::geometry)), 4326)::geography,
               current_location_updated_at = $4::timestamptz
         FROM dispensaries d
         WHERE drivers.id = $1::uuid AND d.id = $2::uuid`,
        // Ages are relative to the frozen app clock, not the DB's now().
        [
          DRIVER_ID,
          SEED_IDS.dispensary.mpls,
          lngOffset,
          new Date(Date.now() - ageSeconds * 1000).toISOString(),
        ],
      );
    };

    // ~160 km east of the pickup: outside any dispatch radius.
    await placeDriver(2, 0);
    const far = await post(`/v1/driver/deliveries/${orderId}/claim`, {});
    expect(far.statusCode, far.body).toBe(422);
    expect(far.json<ErrorBody>().error.code).toBe('DRIVER_OUT_OF_RANGE');

    // At the pickup, but the fix is 10 minutes old.
    await placeDriver(0, 600);
    const stale = await post(`/v1/driver/deliveries/${orderId}/claim`, {});
    expect(stale.statusCode, stale.body).toBe(422);
    expect(stale.json<ErrorBody>().error.code).toBe('DRIVER_LOCATION_STALE');

    await placeDriver(0, 0);
    const board = await app.inject({
      method: 'GET',
      url: '/v1/driver/deliveries/available',
      headers: bearer(driverToken),
    });
    expect(board.statusCode, board.body).toBe(200);
    const listed = board
      .json<{ deliveries: { orderId: string; dropoff: { lat: number; lng: number } }[] }>()
      .deliveries.find((d) => d.orderId === orderId);
    expect(listed?.dropoff).toEqual({ lat: 44.98, lng: -93.26 });

    expect(await statusOf(orderId)).toBe('awaiting_driver');
  });

  it('return from id_scan_failed frees the driver and restocks once (H-12)', async () => {
    const orderId = await seedOrder({ status: 'id_scan_failed', quantity: 2 });
    await assignDriver(orderId, 'en_route_dropoff');
    const before = await stockOf(LISTING_ID);

    const res = await post(`/v1/driver/orders/${orderId}/return`, {
      reason: 'recipient had no valid ID',
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(await statusOf(orderId)).toBe('returned_to_store');
    expect(await driverRow()).toMatchObject({ current_order_id: null, current_status: 'online' });
    expect(await stockOf(LISTING_ID)).toBe(before + 2);

    const again = await post(`/v1/driver/orders/${orderId}/return`, { reason: 'again' });
    expect(again.statusCode).toBe(422);
    expect(await stockOf(LISTING_ID)).toBe(before + 2);
  });

  it('return requires a reason', async () => {
    const orderId = await seedOrder({ status: 'id_scan_failed' });
    await assignDriver(orderId, 'en_route_dropoff');
    const res = await post(`/v1/driver/orders/${orderId}/return`, { reason: '' });
    expect(res.statusCode).toBe(422);
    expect(await statusOf(orderId)).toBe('id_scan_failed');
  });

  it('delivery outside the sale window is refused; the order is then returned (H-4)', async () => {
    const orderId = await seedOrder({ status: 'id_scan_passed', deliveryIdScanPassed: true });
    await assignDriver(orderId, 'en_route_dropoff');

    // 09:00 UTC is 03:00-04:00 in Chicago: inside MN's 02:00-08:00 closure.
    const real = new Date();
    vi.setSystemTime(
      new Date(Date.UTC(real.getUTCFullYear(), real.getUTCMonth(), real.getUTCDate(), 9, 0, 0)),
    );

    const refused = await post(`/v1/driver/orders/${orderId}/delivery-confirm`, {
      location: null,
      notes: null,
    });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json<ErrorBody>().error.code).toBe('COMPLIANCE_HOURS_VIOLATION');
    expect(await statusOf(orderId)).toBe('id_scan_passed');
    expect(await driverRow()).toMatchObject({ current_order_id: orderId });

    const returned = await post(`/v1/driver/orders/${orderId}/return`, {
      reason: 'sale window closed before handoff',
    });
    expect(returned.statusCode, returned.body).toBe(201);
    expect(await statusOf(orderId)).toBe('returned_to_store');
    expect(await driverRow()).toMatchObject({ current_order_id: null, current_status: 'online' });
  });

  it('id-scan-session is refused after 3 failed verifications (M-24)', async () => {
    const orderId = await seedOrder({ status: 'id_scan_failed' });
    await assignDriver(orderId, 'en_route_dropoff');
    for (const ref of ['v-1', 'v-2', 'v-3']) {
      await getPool().sql.unsafe(
        `INSERT INTO age_verifications (id, user_id, context, order_id, provider,
                                        provider_session_id, passed, failure_reason)
         VALUES ($1::uuid, $2::uuid, 'delivery_handoff', $3::uuid, 'veriff', $4, false, 'declined')`,
        [newId(), SEED_IDS.user.customer1, orderId, `${orderId}-${ref}`],
      );
    }

    const res = await post(`/v1/driver/orders/${orderId}/id-scan-session`, undefined);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json<ErrorBody>().error.code).toBe('ID_SCAN_ATTEMPTS_EXHAUSTED');
    expect(await statusOf(orderId)).toBe('id_scan_failed');
  });

  it('decline, retry, decline, retry, resubmission: the cap closes the scan and the driver returns the order (M-24)', async () => {
    const verificationId = 'veriff-session-third';
    const orderId = await seedOrder({ status: 'id_scan_pending', scanRef: verificationId });
    await assignDriver(orderId, 'en_route_dropoff');
    await insertDeclinedSessions(orderId, ['v-1', 'v-2']);

    const res = await veriffWebhook({
      status: 'success',
      verification: {
        id: verificationId,
        status: 'resubmission_requested',
        code: 9103,
        vendorData: orderId,
        reason: 'blurry_document',
        decisionTime: new Date().toISOString(),
      },
    });
    expect(res.statusCode, res.body).toBe(204);
    expect(await statusOf(orderId)).toBe('id_scan_failed');
    const [event] = await getPool().sql.unsafe<{ reason: string }[]>(
      `SELECT payload->>'reason' AS reason FROM order_events
        WHERE order_id = $1::uuid AND event_type = 'ID_SCAN_FAILED'`,
      [orderId],
    );
    expect(event?.reason).toBe('attempts_exhausted');

    const session = await post(`/v1/driver/orders/${orderId}/id-scan-session`, undefined);
    expect(session.statusCode, session.body).toBe(409);
    expect(session.json<ErrorBody>().error.code).toBe('ID_SCAN_ATTEMPTS_EXHAUSTED');

    const returned = await post(`/v1/driver/orders/${orderId}/return`, {
      reason: 'recipient could not complete the ID check',
    });
    expect(returned.statusCode, returned.body).toBe(201);
    expect(await statusOf(orderId)).toBe('returned_to_store');
    expect(await driverRow()).toMatchObject({ current_order_id: null, current_status: 'online' });
  });

  it('id-scan-session on a pending order already at the cap opens the return route (M-24)', async () => {
    const orderId = await seedOrder({ status: 'id_scan_pending', scanRef: 'veriff-pending' });
    await assignDriver(orderId, 'en_route_dropoff');
    await insertDeclinedSessions(orderId, ['v-1', 'v-2', 'v-3']);

    const session = await post(`/v1/driver/orders/${orderId}/id-scan-session`, undefined);
    expect(session.statusCode, session.body).toBe(409);
    expect(session.json<ErrorBody>().error.code).toBe('ID_SCAN_ATTEMPTS_EXHAUSTED');
    expect(await statusOf(orderId)).toBe('id_scan_failed');

    const returned = await post(`/v1/driver/orders/${orderId}/return`, {
      reason: 'ID check attempts used up',
    });
    expect(returned.statusCode, returned.body).toBe(201);
    expect(await statusOf(orderId)).toBe('returned_to_store');
  });

  it('an approval after a resubmission on the same session stores the pass and the DOB (C-4)', async () => {
    const verificationId = 'veriff-session-resubmitted';
    const orderId = await seedOrder({ status: 'id_scan_pending', scanRef: verificationId });
    await assignDriver(orderId, 'en_route_dropoff');

    const resubmitted = await veriffWebhook({
      status: 'success',
      verification: {
        id: verificationId,
        status: 'resubmission_requested',
        code: 9103,
        vendorData: orderId,
        reason: 'blurry_document',
        decisionTime: new Date().toISOString(),
      },
    });
    expect(resubmitted.statusCode, resubmitted.body).toBe(204);
    expect(await statusOf(orderId)).toBe('id_scan_pending');

    const approved = await veriffWebhook({
      status: 'success',
      verification: {
        id: verificationId,
        status: 'approved',
        code: 9001,
        vendorData: orderId,
        decisionTime: new Date().toISOString(),
        person: { firstName: 'ALICE', lastName: 'KIM', dateOfBirth: '1992-03-14' },
      },
    });
    expect(approved.statusCode, approved.body).toBe(204);
    expect(await statusOf(orderId)).toBe('id_scan_passed');

    // The document DOB is Restricted (0034, M-17): NULL in the plaintext
    // column, sealed in document_dob_value_enc, opened by the repository.
    const rows = await getPool().sql.unsafe<
      {
        passed: boolean;
        failure_reason: string | null;
        document_dob_value: string | null;
        has_sealed_dob: boolean;
        decision_final: boolean;
      }[]
    >(
      `SELECT passed, failure_reason, document_dob_value::text AS document_dob_value,
              document_dob_value_enc IS NOT NULL AS has_sealed_dob, decision_final
         FROM age_verifications WHERE provider_session_id = $1`,
      [verificationId],
    );
    expect(rows).toEqual([
      {
        passed: true,
        failure_reason: null,
        document_dob_value: null,
        has_sealed_dob: true,
        decision_final: true,
      },
    ]);
    const opened = await new AgeVerificationsRepository(getPool().db).findByProviderSessionId(
      'veriff',
      verificationId,
    );
    expect(opened?.documentDobValue).toBe('1992-03-14');
  });

  it('a Veriff approval of an under-21 document fails the scan and stores the DOB (C-4)', async () => {
    const verificationId = 'veriff-session-minor';
    const orderId = await seedOrder({ status: 'id_scan_pending', scanRef: verificationId });
    await assignDriver(orderId, 'en_route_dropoff');

    const minorDob = `${new Date().getUTCFullYear() - 18}-01-01`;
    const res = await veriffWebhook({
      status: 'success',
      verification: {
        id: verificationId,
        status: 'approved',
        code: 9001,
        vendorData: orderId,
        decisionTime: new Date().toISOString(),
        person: { firstName: 'ALICE', lastName: 'KIM', dateOfBirth: minorDob },
      },
    });
    expect(res.statusCode, res.body).toBe(204);
    expect(await statusOf(orderId)).toBe('id_scan_failed');

    const [av] = await getPool().sql.unsafe<
      {
        passed: boolean;
        failure_reason: string | null;
        document_dob_value: string | null;
        has_sealed_dob: boolean;
      }[]
    >(
      `SELECT passed, failure_reason, document_dob_value::text AS document_dob_value,
              document_dob_value_enc IS NOT NULL AS has_sealed_dob
         FROM age_verifications WHERE provider_session_id = $1`,
      [verificationId],
    );
    expect(av).toEqual({
      passed: false,
      failure_reason: 'handoff_underage',
      document_dob_value: null,
      has_sealed_dob: true,
    });
    const opened = await new AgeVerificationsRepository(getPool().db).findByProviderSessionId(
      'veriff',
      verificationId,
    );
    expect(opened?.documentDobValue).toBe(minorDob);
  });

  it('a Veriff approval matching the adult customer passes the scan (C-4)', async () => {
    const verificationId = 'veriff-session-adult';
    const orderId = await seedOrder({ status: 'id_scan_pending', scanRef: verificationId });
    await assignDriver(orderId, 'en_route_dropoff');

    const res = await veriffWebhook({
      status: 'success',
      verification: {
        id: verificationId,
        status: 'approved',
        code: 9001,
        vendorData: orderId,
        decisionTime: new Date().toISOString(),
        person: { firstName: 'ALICE', lastName: 'KIM', dateOfBirth: '1992-03-14' },
      },
    });
    expect(res.statusCode, res.body).toBe(204);
    expect(await statusOf(orderId)).toBe('id_scan_passed');
  });

  it('vendor cancel of an accepted order restocks once (H-12 STORE_CANCEL)', async () => {
    const orderId = await seedOrder({ status: 'prepping', driverId: null, quantity: 3 });
    const before = await stockOf(LISTING_ID);
    const token = signTokenFor(app, { userId: SEED_IDS.user.mplsOwner, role: 'owner' });

    const res = await app.inject({
      method: 'POST',
      url: `/v1/vendor/orders/${orderId}/cancel`,
      headers: {
        ...bearer(token),
        'content-type': 'application/json',
        'x-dispensary-id': SEED_IDS.dispensary.mpls,
      },
      payload: { reason: 'out of stock on the shelf' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await statusOf(orderId)).toBe('canceled');
    expect(await stockOf(LISTING_ID)).toBe(before + 3);

    const [row] = await getPool().sql.unsafe<{ cancel_reason: string; canceled_by: string }[]>(
      `SELECT cancel_reason, canceled_by FROM orders WHERE id = $1::uuid`,
      [orderId],
    );
    expect(row).toEqual({
      cancel_reason: 'out of stock on the shelf',
      canceled_by: SEED_IDS.user.mplsOwner,
    });
  });

  // ---------------------------------------------------------------------------

  function post(
    url: string,
    payload: Record<string, unknown> | undefined,
  ): ReturnType<NestFastifyApplication['inject']> {
    return app.inject({
      method: 'POST',
      url,
      headers:
        payload === undefined
          ? bearer(driverToken)
          : { ...bearer(driverToken), 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  function veriffWebhook(body: unknown): ReturnType<NestFastifyApplication['inject']> {
    const raw = JSON.stringify(body);
    return app.inject({
      method: 'POST',
      url: '/v1/webhooks/veriff',
      headers: {
        'content-type': 'application/json',
        'x-hmac-signature': createHmac('sha256', VERIFF_SECRET).update(raw).digest('hex'),
      },
      payload: raw,
    });
  }
});

interface SeedOrderInput {
  readonly status: string;
  readonly driverId?: string | null;
  readonly deliveryIdScanPassed?: boolean;
  readonly scanRef?: string;
  readonly quantity?: number;
}

async function seedOrder(input: SeedOrderInput): Promise<string> {
  const pool = getPool();
  const orderId = newId();
  const shortCode = `L${String(Math.floor(Math.random() * 100_000)).padStart(5, '0')}`;
  const [address] = await pool.sql.unsafe<{ id: string }[]>(
    `SELECT id FROM user_addresses WHERE user_id = $1 LIMIT 1`,
    [SEED_IDS.user.customer1],
  );
  await pool.sql.unsafe(
    `INSERT INTO orders (id, short_code, user_id, dispensary_id, driver_id,
                         delivery_address_id, status,
                         subtotal_cents, cannabis_tax_cents, sales_tax_cents,
                         delivery_fee_cents, driver_tip_cents, total_cents,
                         delivery_id_scan_passed, delivery_id_scan_ref,
                         compliance_check_payload, delivery_address_snapshot)
     VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid,
             $6::uuid, $7,
             1000, 100, 87, 599, 0, 1786,
             $8, $9,
             '{}'::jsonb, $10::jsonb)`,
    [
      orderId,
      shortCode,
      SEED_IDS.user.customer1,
      SEED_IDS.dispensary.mpls,
      input.driverId === undefined ? DRIVER_USER_ID : input.driverId,
      address!.id,
      input.status,
      input.deliveryIdScanPassed ?? null,
      input.scanRef ?? null,
      JSON.stringify(DROPOFF_SNAPSHOT),
    ],
  );
  if (input.quantity !== undefined) {
    await pool.sql.unsafe(
      `INSERT INTO order_items (order_id, listing_id, product_snapshot, quantity,
                                unit_price_cents, line_subtotal_cents, thc_mg_total,
                                cannabis_tax_cents, sales_tax_cents)
       VALUES ($1::uuid, $2::uuid, '{}'::jsonb, $3, 500, $4, '0', 0, 0)`,
      [orderId, LISTING_ID, input.quantity, 500 * input.quantity],
    );
  }
  return orderId;
}

async function assignDriver(orderId: string, status: string): Promise<void> {
  await getPool().sql.unsafe(
    `UPDATE drivers SET current_order_id = $2::uuid, current_status = $3 WHERE id = $1::uuid`,
    [DRIVER_ID, orderId, status],
  );
  await getPool().sql.unsafe(
    `INSERT INTO driver_shifts (driver_id, started_at) VALUES ($1::uuid, now())`,
    [DRIVER_ID],
  );
}

async function setOrder(
  orderId: string,
  status: string,
  opts: { readonly deliveryIdScanPassed: boolean },
): Promise<void> {
  await getPool().sql.unsafe(
    `UPDATE orders SET status = $2, delivery_id_scan_passed = $3 WHERE id = $1::uuid`,
    [orderId, status, opts.deliveryIdScanPassed],
  );
}

/** Declined Veriff sessions recorded against the order before this test. */
async function insertDeclinedSessions(orderId: string, refs: readonly string[]): Promise<void> {
  for (const ref of refs) {
    await getPool().sql.unsafe(
      `INSERT INTO age_verifications (id, user_id, context, order_id, provider,
                                      provider_session_id, passed, failure_reason)
       VALUES ($1::uuid, $2::uuid, 'delivery_handoff', $3::uuid, 'veriff', $4, false, 'declined')`,
      [newId(), SEED_IDS.user.customer1, orderId, `${orderId}-${ref}`],
    );
  }
}

async function statusOf(orderId: string): Promise<string> {
  const rows = await getPool().sql.unsafe<{ status: string }[]>(
    `SELECT status FROM orders WHERE id = $1::uuid`,
    [orderId],
  );
  return rows[0]!.status;
}

async function driverRow(): Promise<{
  current_order_id: string | null;
  current_status: string;
  total_deliveries: number;
}> {
  const rows = await getPool().sql.unsafe<
    { current_order_id: string | null; current_status: string; total_deliveries: number }[]
  >(`SELECT current_order_id, current_status, total_deliveries FROM drivers WHERE id = $1::uuid`, [
    DRIVER_ID,
  ]);
  return rows[0]!;
}

async function stockOf(listingId: string): Promise<number> {
  const rows = await getPool().sql.unsafe<{ quantity_available: number }[]>(
    `SELECT quantity_available FROM dispensary_listings WHERE id = $1::uuid`,
    [listingId],
  );
  return rows[0]!.quantity_available;
}
