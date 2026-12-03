/**
 * GET /v1/me/export and DELETE /v1/me end-to-end against real Postgres
 * (spec §8.2, audit M-19).
 *
 * Export: the caller gets their own records — decrypted DOB, every address,
 * payment methods (bank name / last4 but never the Aeropay processor ref),
 * orders with items and payments, sessions — with `Cache-Control: no-store`,
 * and never another user's data or internal security material.
 *
 * Deletion: beyond tombstoning, every identifying field the audit found left
 * behind is scrubbed at rest — address line/geocode/instructions, payment
 * refs (sealed + blind index + legacy) / bank name / last4, KYC provider ref,
 * session IP / user agent — and push tokens are deleted. Retained statutory
 * rows (orders, payment transactions) survive.
 */
import { PushTokensRepository, SessionsRepository } from '@dankdash/db';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/build-app.js';
import { SEED_IDS, bearer, getPool, resetRateLimit, seedFixtures, signTokenFor } from './setup.js';

const ALICE = SEED_IDS.user.customer1;
const DEREK = SEED_IDS.user.customer4;
const ALICE_ADDRESS = '1010 Hennepin Ave Apt 312';

interface ExportBody {
  readonly formatVersion: number;
  readonly profile: { readonly id: string; readonly email: string; readonly dateOfBirth: string };
  readonly addresses: readonly { readonly line1: string; readonly deletedAt: string | null }[];
  readonly paymentMethods: readonly { readonly bankName: string | null }[];
  readonly orders: readonly {
    readonly id: string;
    readonly rating: { readonly overall: number | null; readonly review: string | null } | null;
    readonly dispute: { readonly description: string } | null;
    readonly items: readonly unknown[];
    readonly payments: readonly { readonly amountCents: number }[];
  }[];
  readonly sessions: readonly { readonly ipAddress: string | null }[];
  readonly pushDevices: readonly unknown[];
}

async function insertCanceledOrder(): Promise<string> {
  const pool = getPool();
  const [address] = await pool.sql<{ id: string }[]>`
    SELECT id FROM user_addresses WHERE user_id = ${ALICE} LIMIT 1
  `;
  const shortCode = `PRV${String(Math.floor(Math.random() * 1_000_000))}`;
  const [order] = await pool.sql<{ id: string }[]>`
    INSERT INTO orders (
      short_code, user_id, dispensary_id, delivery_address_id, status, canceled_at,
      subtotal_cents, cannabis_tax_cents, sales_tax_cents, delivery_fee_cents, total_cents,
      compliance_check_payload, delivery_address_snapshot
    ) VALUES (
      ${shortCode}, ${ALICE}, ${SEED_IDS.dispensary.mpls}, ${address!.id}, 'canceled', now(),
      4000, 400, 300, 0, 4700, '{}'::jsonb, ${JSON.stringify({ line1: ALICE_ADDRESS })}::jsonb
    ) RETURNING id
  `;
  await pool.sql`
    INSERT INTO order_items (
      order_id, listing_id, product_snapshot, quantity, unit_price_cents,
      line_subtotal_cents, thc_mg_total, cannabis_tax_cents, sales_tax_cents
    ) VALUES (
      ${order!.id}, ${SEED_IDS.listing.mplsNorthernLights7g}, '{"name":"Northern Lights"}'::jsonb,
      1, 4000, 4000, 1400, 400, 300
    )
  `;
  await pool.sql`
    INSERT INTO payment_transactions (order_id, provider, provider_ref, amount_cents, status)
    VALUES (${order!.id}, 'aeropay', ${`pay_${shortCode}`}, 4700, 'canceled')
  `;
  return order!.id;
}

describe('privacy — data export + account deletion', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    app = await buildTestApp();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await seedFixtures();
    resetRateLimit(app);
  });

  async function seedDeviceTrail(): Promise<void> {
    const pool = getPool();
    await new SessionsRepository(pool.db).create({
      userId: ALICE,
      familyId: '01936000-0000-7000-8000-000000000001',
      refreshTokenHash: Buffer.from(`hash-${String(Math.random())}`),
      ipAddress: '203.0.113.7',
      userAgent: 'DankDash/1.0 (iPhone)',
      deviceId: 'device-alice',
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await new PushTokensRepository(pool.db).upsert({
      userId: ALICE,
      deviceId: 'device-alice',
      apnsToken: 'apns-token-alice',
      platform: 'ios',
      appVariant: 'consumer',
    });
  }

  it('exports the caller’s own data with no-store and no internal secrets', async () => {
    const orderId = await insertCanceledOrder();
    await seedDeviceTrail();
    const pool = getPool();
    await pool.sql`
      UPDATE orders SET customer_rating = 2, customer_review = 'Bag arrived torn', rated_at = now()
      WHERE id = ${orderId}
    `;
    await pool.sql`
      INSERT INTO order_disputes (order_id, dispensary_id, opened_by_user_id, category, description)
      VALUES (${orderId}, ${SEED_IDS.dispensary.mpls}, ${ALICE}, 'quality', 'Edibles were melted')
    `;
    const token = signTokenFor(app, { userId: ALICE, role: 'customer' });

    const res = await app.inject({ method: 'GET', url: '/v1/me/export', headers: bearer(token) });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<ExportBody>();
    expect(body.formatVersion).toBe(1);
    expect(body.profile).toMatchObject({ id: ALICE, dateOfBirth: '1992-03-14' });
    expect(body.addresses.some((a) => a.line1 === ALICE_ADDRESS)).toBe(true);
    expect(body.paymentMethods.length).toBeGreaterThan(0);
    expect(body.paymentMethods.every((m) => m.bankName !== null)).toBe(true);
    const order = body.orders.find((o) => o.id === orderId);
    expect(order?.items).toHaveLength(1);
    expect(order?.payments[0]?.amountCents).toBe(4700);
    expect(order?.rating).toMatchObject({ overall: 2, review: 'Bag arrived torn' });
    expect(order?.dispute?.description).toBe('Edibles were melted');
    expect(body.sessions.some((s) => s.ipAddress === '203.0.113.7')).toBe(true);
    expect(body.pushDevices).toHaveLength(1);

    // Internal security material and processor handles never leave.
    const raw = res.body;
    expect(raw).not.toContain('aeropay-pm-');
    expect(raw).not.toMatch(/passwordHash|mfaSecret|refreshTokenHash|_enc|Hash"/);
    expect(raw).not.toContain('apns-token-alice');
    // And no other customer's records.
    expect(raw).not.toContain(DEREK);
  });

  it('rate-limits exports per user', async () => {
    const token = signTokenFor(app, { userId: ALICE, role: 'customer' });
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/v1/me/export', headers: bearer(token) });
      codes.push(res.statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 429]);
  });

  it('scrubs addresses, payment refs, KYC ref, sessions and push tokens on deletion', async () => {
    const orderId = await insertCanceledOrder();
    await seedDeviceTrail();
    const pool = getPool();
    const token = signTokenFor(app, { userId: ALICE, role: 'customer' });

    const res = await app.inject({ method: 'DELETE', url: '/v1/me', headers: bearer(token) });
    expect(res.statusCode).toBe(200);

    const [user] = await pool.sql<
      {
        email: string;
        dob: string | null;
        dob_enc: Uint8Array | null;
        kyc_provider: string | null;
        kyc_provider_ref: string | null;
      }[]
    >`
      SELECT email, date_of_birth::text AS dob, date_of_birth_enc AS dob_enc,
             kyc_provider, kyc_provider_ref
      FROM users WHERE id = ${ALICE}
    `;
    expect(user).toMatchObject({
      email: `deleted+${ALICE}@deleted.invalid`,
      dob: null,
      dob_enc: null,
      kyc_provider: null,
      kyc_provider_ref: null,
    });

    const addresses = await pool.sql<
      {
        line1: string;
        line2: string | null;
        label: string | null;
        instructions: string | null;
        x: number;
        y: number;
        deleted_at: Date | null;
      }[]
    >`
      SELECT line1, line2, label, delivery_instructions AS instructions,
             ST_X(location::geometry) AS x, ST_Y(location::geometry) AS y, deleted_at
      FROM user_addresses WHERE user_id = ${ALICE}
    `;
    expect(addresses.length).toBeGreaterThan(0);
    for (const a of addresses) {
      expect(a).toMatchObject({ line1: '[deleted]', line2: null, label: null, instructions: null });
      expect([a.x, a.y]).toEqual([0, 0]);
      expect(a.deleted_at).not.toBeNull();
    }

    const methods = await pool.sql<
      {
        ref: string | null;
        ref_enc: Uint8Array | null;
        ref_hash: Uint8Array | null;
        bank: string | null;
        bank_enc: Uint8Array | null;
        last4: string | null;
        status: string;
      }[]
    >`
      SELECT aeropay_payment_method_ref AS ref, aeropay_payment_method_ref_enc AS ref_enc,
             aeropay_payment_method_ref_hash AS ref_hash, bank_name AS bank,
             bank_name_enc AS bank_enc, last4, status
      FROM payment_methods WHERE user_id = ${ALICE}
    `;
    expect(methods.length).toBeGreaterThan(0);
    for (const m of methods) {
      expect(m).toEqual({
        ref: null,
        ref_enc: null,
        ref_hash: null,
        bank: null,
        bank_enc: null,
        last4: null,
        status: 'revoked',
      });
    }

    const sessions = await pool.sql<
      { ip: string | null; ua: string | null; device: string | null; revoked: Date | null }[]
    >`
      SELECT ip_address::text AS ip, user_agent AS ua, device_id AS device, revoked_at AS revoked
      FROM sessions WHERE user_id = ${ALICE}
    `;
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) {
      expect(s).toMatchObject({ ip: null, ua: null, device: null });
      expect(s.revoked).not.toBeNull();
    }

    const [push] = await pool.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM push_tokens WHERE user_id = ${ALICE}
    `;
    expect(push!.n).toBe(0);

    // Statutory records are retained.
    const [retained] = await pool.sql<{ orders: number; payments: number }[]>`
      SELECT (SELECT count(*)::int FROM orders WHERE id = ${orderId}) AS orders,
             (SELECT count(*)::int FROM payment_transactions WHERE order_id = ${orderId}) AS payments
    `;
    expect(retained).toEqual({ orders: 1, payments: 1 });

    // Other users are untouched.
    const [derek] = await pool.sql<{ line1: string }[]>`
      SELECT line1 FROM user_addresses WHERE user_id = ${DEREK} LIMIT 1
    `;
    expect(derek!.line1).not.toBe('[deleted]');

    // A leftover access token for the deleted account cannot export.
    const after = await app.inject({ method: 'GET', url: '/v1/me/export', headers: bearer(token) });
    expect(after.statusCode).toBe(404);
  });
});
