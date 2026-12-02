/**
 * Staff provisioning + vendor authorization end-to-end (audit 2026-12-02:
 * C-6, M-1, M-29, L-6) against real Postgres through Fastify.
 *
 *   1. Admin creates a dispensary with ownerEmail → that user is an
 *      accepted owner, sees the onboarding store, and the store activates.
 *   2. The owner invites a customer (uniform 202), the invitee sees the
 *      pending invite, is refused vendor access until accepting, and the
 *      accept promotes their global role.
 *   3. Removal → access gone; re-invite reuses the row (no 500).
 *   4. Per-dispensary role wins over the global role: a global owner who is a
 *      budtender elsewhere cannot use manager+ routes there.
 *   5. A paused dispensary refuses its staff.
 */
import { randomUUID } from 'node:crypto';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/build-app.js';
import { bearer, getPool, resetRateLimit, SEED_IDS, seedFixtures, signTokenFor } from './setup.js';

const POLYGON = {
  type: 'Polygon' as const,
  coordinates: [
    [
      [-93.33, 44.88],
      [-93.33, 45.06],
      [-93.18, 45.06],
      [-93.18, 44.88],
      [-93.33, 44.88],
    ],
  ],
};
const HOURS = {
  mon: { open: '09:00', close: '21:00' },
  tue: { open: '09:00', close: '21:00' },
  wed: { open: '09:00', close: '21:00' },
  thu: { open: '09:00', close: '21:00' },
  fri: { open: '09:00', close: '22:00' },
  sat: { open: '10:00', close: '22:00' },
  sun: { open: '10:00', close: '20:00' },
} as const;

type Role = 'customer' | 'budtender' | 'manager' | 'owner' | 'driver' | 'admin' | 'superadmin';

describe('staff provisioning and vendor authorization (C-6, M-1, M-29, L-6)', () => {
  let app: NestFastifyApplication;
  let adminId: string;

  beforeAll(async () => {
    app = await buildTestApp();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await seedFixtures();
    resetRateLimit(app);
    adminId = await insertUser('admin', 'ops.admin@example.com');
  });

  async function insertUser(role: Role, email: string): Promise<string> {
    const id = randomUUID();
    await getPool().sql.unsafe(
      `INSERT INTO users (id, email, password_hash, role, status) VALUES ($1::uuid, $2, 'x', $3::user_role, 'active')`,
      [id, email, role],
    );
    return id;
  }

  async function roleOf(userId: string): Promise<string> {
    const rows = await getPool().sql.unsafe<{ role: string }[]>(
      `SELECT role FROM users WHERE id = $1::uuid`,
      [userId],
    );
    return rows[0]?.role ?? '';
  }

  function token(userId: string, role: Role): string {
    return signTokenFor(app, { userId, role });
  }

  function json(t: string): Record<string, string> {
    return { ...bearer(t), 'content-type': 'application/json' };
  }

  async function vendorGet(t: string, dispensaryId: string, url = '/v1/vendor/staff') {
    const res = await app.inject({
      method: 'GET',
      url,
      headers: { ...bearer(t), 'x-dispensary-id': dispensaryId },
    });
    return { status: res.statusCode, code: res.json<{ error?: { code: string } }>().error?.code };
  }

  it('provisions a new dispensary end to end', async () => {
    const ownerId = await insertUser('customer', 'new.owner@example.com');
    const admin = token(adminId, 'admin');

    const created = await app.inject({
      method: 'POST',
      url: '/v1/admin/dispensaries',
      headers: json(admin),
      payload: {
        legalName: 'Fresh Store LLC',
        licenseNumber: 'MN-C6-0001',
        licenseType: 'retailer',
        licenseIssuedAt: '2024-01-01',
        licenseExpiresAt: '2030-12-31',
        addressLine1: '1 Test St',
        city: 'Minneapolis',
        region: 'MN',
        postalCode: '55401',
        location: { type: 'Point', coordinates: [-93.273, 44.987] },
        deliveryPolygon: POLYGON,
        hours: HOURS,
        ownerEmail: ' New.Owner@example.com ',
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const dispensaryId = created.json<{ id: string }>().id;
    expect(await roleOf(ownerId)).toBe('owner');

    // The owner sees the onboarding store and can act for it.
    const owner = token(ownerId, 'owner');
    const mine = await app.inject({
      method: 'GET',
      url: '/v1/me/dispensaries',
      headers: bearer(owner),
    });
    expect(
      mine.json<{ memberships: Array<{ dispensaryId: string; acceptedAt: string | null }> }>()
        .memberships,
    ).toEqual([
      expect.objectContaining({ dispensaryId, acceptedAt: expect.any(String) as string }),
    ]);
    expect((await vendorGet(owner, dispensaryId)).status).toBe(200);

    // Invite: identical answer for a real and a non-existent account.
    const inviteeId = await insertUser('customer', 'invitee@example.com');
    for (const email of ['invitee@example.com', 'ghost.person@example.com']) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/vendor/staff',
        headers: { ...json(owner), 'x-dispensary-id': dispensaryId },
        payload: { email, role: 'manager' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ status: 'invited', email, role: 'manager' });
    }

    // Pending invite: visible to the invitee, but no vendor access yet.
    const invitee = token(inviteeId, 'customer');
    const pending = await app.inject({
      method: 'GET',
      url: '/v1/me/dispensaries',
      headers: bearer(invitee),
    });
    expect(
      pending.json<{ memberships: Array<{ acceptedAt: string | null }> }>().memberships[0]
        ?.acceptedAt,
    ).toBeNull();
    expect(await vendorGet(token(inviteeId, 'manager'), dispensaryId)).toEqual({
      status: 403,
      code: 'STAFF_INVITE_PENDING',
    });

    // Accept → promoted to manager.
    const accept = await app.inject({
      method: 'POST',
      url: `/v1/me/dispensaries/${dispensaryId}/accept-invite`,
      headers: bearer(invitee),
    });
    expect(accept.statusCode, accept.body).toBe(200);
    expect(accept.json()).toMatchObject({ dispensaryId, staffRole: 'manager' });
    expect(await roleOf(inviteeId)).toBe('manager');
    expect((await vendorGet(token(inviteeId, 'manager'), dispensaryId)).status).toBe(200);

    // Activation now passes the accepted-owner gate.
    const activate = await app.inject({
      method: 'POST',
      url: `/v1/admin/dispensaries/${dispensaryId}/activate`,
      headers: bearer(admin),
    });
    expect(activate.statusCode).toBe(201);

    // Remove → access gone; re-invite updates the row instead of a 500.
    const roster = await app.inject({
      method: 'GET',
      url: '/v1/vendor/staff',
      headers: { ...bearer(owner), 'x-dispensary-id': dispensaryId },
    });
    const staffRow = roster
      .json<{ staff: Array<{ id: string; userId: string }> }>()
      .staff.find((s) => s.userId === inviteeId);
    const del = await app.inject({
      method: 'DELETE',
      url: `/v1/vendor/staff/${staffRow?.id ?? ''}`,
      headers: { ...bearer(owner), 'x-dispensary-id': dispensaryId },
    });
    expect(del.statusCode).toBe(204);
    expect((await vendorGet(token(inviteeId, 'manager'), dispensaryId)).status).toBe(403);
    const reinvite = await app.inject({
      method: 'POST',
      url: '/v1/vendor/staff',
      headers: { ...json(owner), 'x-dispensary-id': dispensaryId },
      payload: { email: 'invitee@example.com', role: 'budtender' },
    });
    expect(reinvite.statusCode).toBe(202);
    const rows = await getPool().sql.unsafe<
      { id: string; role: string; removed_at: Date | null }[]
    >(
      `SELECT id, role, removed_at FROM dispensary_staff WHERE dispensary_id = $1::uuid AND user_id = $2::uuid`,
      [dispensaryId, inviteeId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: staffRow?.id, role: 'budtender', removed_at: null });
  });

  it('authorizes on the per-dispensary staff role, not the global role (M-1)', async () => {
    // STP's owner (global role owner) is only a budtender at MPLS.
    await getPool().sql.unsafe(
      `INSERT INTO dispensary_staff (id, dispensary_id, user_id, role, accepted_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'budtender', now())`,
      [randomUUID(), SEED_IDS.dispensary.mpls, SEED_IDS.user.stpOwner],
    );
    const t = token(SEED_IDS.user.stpOwner, 'owner');
    // Staff management and settings are manager+ at MPLS: refused.
    expect(await vendorGet(t, SEED_IDS.dispensary.mpls)).toEqual({
      status: 403,
      code: 'STAFF_ROLE_FORBIDDEN',
    });
    expect((await vendorGet(t, SEED_IDS.dispensary.mpls, '/v1/vendor/settings')).status).toBe(403);
    // Budtender routes still work there; owner routes still work at STP.
    expect((await vendorGet(t, SEED_IDS.dispensary.mpls, '/v1/vendor/listings')).status).toBe(200);
    expect((await vendorGet(t, SEED_IDS.dispensary.stp)).status).toBe(200);
  });

  it('refuses staff of a paused dispensary', async () => {
    await getPool().sql.unsafe(`UPDATE dispensaries SET status = 'paused' WHERE id = $1::uuid`, [
      SEED_IDS.dispensary.mpls,
    ]);
    expect(
      await vendorGet(token(SEED_IDS.user.mplsOwner, 'owner'), SEED_IDS.dispensary.mpls),
    ).toEqual({ status: 403, code: 'DISPENSARY_UNAVAILABLE' });
  });

  it('attaches an owner to an existing dispensary via the admin endpoint', async () => {
    const userId = await insertUser('budtender', 'second.owner@example.com');
    const res = await app.inject({
      method: 'POST',
      url: `/v1/admin/dispensaries/${SEED_IDS.dispensary.mg}/owner`,
      headers: json(token(adminId, 'admin')),
      payload: { email: 'second.owner@example.com' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ userId, staffRole: 'owner' });
    expect(await roleOf(userId)).toBe('owner');
    const missing = await app.inject({
      method: 'POST',
      url: `/v1/admin/dispensaries/${SEED_IDS.dispensary.mg}/owner`,
      headers: json(token(adminId, 'admin')),
      payload: { email: 'nobody.here@example.com' },
    });
    expect(missing.statusCode).toBe(404);
  });
});
