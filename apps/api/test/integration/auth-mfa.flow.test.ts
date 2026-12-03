/**
 * End-to-end auth hardening against real Postgres + Redis through Fastify
 * (audit 2026-12-02: H-15, H-16, L-5, L-6, M-6, contracts doc "Auth and MFA").
 *
 *   - A privileged user without MFA gets tokens with mfaEnrollmentRequired,
 *     is 403 MFA_ENROLLMENT_REQUIRED everywhere except the allowlist, and
 *     can enroll (setup needs the current password, confirm needs a code).
 *   - The confirm response is a [pwd,otp] session that passes the gate; the
 *     superseded session is dead; refresh keeps amr.
 *   - Logout kills the access token immediately (sid revocation).
 *   - Socket tickets are issued for the session and are not HTTP tokens.
 *   - Per-account lockout catches whitespace/case email variants.
 *   - Account deletion kills the access token at once and publishes a
 *     realtime session eviction (M-6).
 *   - A staff promotion to manager raises the global role, so the next
 *     login requires MFA enrollment and mints a manager-role pwd-only token,
 *     which the realtime privileged gate refuses (H-15, C-6).
 */
import { randomUUID } from 'node:crypto';
import { REALTIME_CONTROL_CHANNEL } from '@dankdash/realtime-events';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Redis } from 'ioredis';
import speakeasy from 'speakeasy';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/build-app.js';
import {
  MemoryRateLimitStore,
  RATE_LIMIT_STORE,
} from '../../src/common/rate-limit/rate-limit-store.js';
import { PasswordService } from '../../src/modules/auth/password/password.service.js';
import { getPool, resetRateLimit, SEED_IDS, seedFixtures, signTokenFor } from './setup.js';

const PASSWORD = 'owner-flow-pass-4821';
const OWNER_EMAIL = 'iris.mpls@example.com';

interface Tokens {
  readonly accessToken: string;
  readonly refreshToken: string;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
}

describe('auth hardening flow (H-15, H-16, L-5, M-6)', () => {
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
    const hash = await app.get(PasswordService).hash(PASSWORD);
    await getPool().sql.unsafe(`UPDATE users SET password_hash = $1 WHERE id = $2::uuid`, [
      hash,
      SEED_IDS.user.mplsOwner,
    ]);
  });

  async function login(
    email: string,
    password = PASSWORD,
    mfaCode?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email, password, ...(mfaCode !== undefined ? { mfaCode } : {}) },
    });
    return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
  }

  async function vendorProbe(token: string): Promise<{ status: number; code?: string }> {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/vendor/staff',
      headers: { ...bearer(token), 'x-dispensary-id': SEED_IDS.dispensary.mpls },
    });
    const body = res.json<{ error?: { code: string } }>();
    return { status: res.statusCode, ...(body.error ? { code: body.error.code } : {}) };
  }

  it('privileged login without MFA is scoped to enrollment until MFA is set up', async () => {
    const first = await login(OWNER_EMAIL);
    expect(first.status).toBe(200);
    expect(first.body['mfaEnrollmentRequired']).toBe(true);
    const tokens = first.body['tokens'] as Tokens;
    expect(claimsOf(tokens.accessToken)['amr']).toEqual(['pwd']);

    // Gate: vendor route refused, allowlist reachable.
    expect(await vendorProbe(tokens.accessToken)).toEqual({
      status: 403,
      code: 'MFA_ENROLLMENT_REQUIRED',
    });
    for (const url of ['/v1/me', '/v1/me/dispensaries']) {
      const res = await app.inject({ method: 'GET', url, headers: bearer(tokens.accessToken) });
      expect(res.statusCode, url).toBe(200);
    }

    // Setup needs the current password; the secret is server-generated.
    const badSetup = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/setup',
      headers: bearer(tokens.accessToken),
      payload: { currentPassword: 'not-the-password-1' },
    });
    expect(badSetup.statusCode).toBe(403);
    expect(badSetup.json<{ error: { code: string } }>().error.code).toBe(
      'CURRENT_PASSWORD_INVALID',
    );
    const setup = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/setup',
      headers: bearer(tokens.accessToken),
      payload: { currentPassword: PASSWORD },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const { secretBase32, expiresAt } = setup.json<{ secretBase32: string; expiresAt: string }>();
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());

    // A client-supplied secret is refused outright.
    const forged = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/confirm',
      headers: bearer(tokens.accessToken),
      payload: { code: '123456', secretBase32: 'JBSWY3DPEHPK3PXP' },
    });
    expect(forged.statusCode).toBe(422);

    const code = speakeasy.totp({ secret: secretBase32, encoding: 'base32' });
    const confirm = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/confirm',
      headers: bearer(tokens.accessToken),
      payload: { code },
    });
    expect(confirm.statusCode, confirm.body).toBe(200);
    const upgraded = confirm.json<{ tokens: Tokens; user: { mfaEnabled: boolean } }>();
    expect(upgraded.user.mfaEnabled).toBe(true);
    expect(claimsOf(upgraded.tokens.accessToken)['amr']).toEqual(['pwd', 'otp']);

    // The password-only session was replaced: its access token is revoked.
    const stale = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: bearer(tokens.accessToken),
    });
    expect(stale.statusCode).toBe(401);
    expect(stale.json<{ error: { code: string } }>().error.code).toBe('TOKEN_REVOKED');

    // The new session passes the gate and keeps amr across refresh.
    expect((await vendorProbe(upgraded.tokens.accessToken)).status).toBe(200);
    const refreshed = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      headers: { 'content-type': 'application/json' },
      payload: { refreshToken: upgraded.tokens.refreshToken },
    });
    expect(refreshed.statusCode).toBe(200);
    const rt = refreshed.json<{ tokens: Tokens }>().tokens;
    expect(claimsOf(rt.accessToken)['amr']).toEqual(['pwd', 'otp']);

    // Socket ticket: issued for this session, not usable over HTTP.
    const ticketRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/socket-ticket',
      headers: { authorization: `Bearer ${rt.accessToken}` },
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = ticketRes.json<{ ticket: string }>();
    expect(claimsOf(ticket)).toMatchObject({
      aud: 'dankdash.socket',
      sid: claimsOf(rt.accessToken)['sid'],
      amr: ['pwd', 'otp'],
    });
    const ticketAsBearer = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: bearer(ticket),
    });
    expect(ticketAsBearer.statusCode).toBe(401);

    // Logout revokes the session: the still-unexpired access token dies now.
    const logout = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: bearer(rt.accessToken),
      payload: { refreshToken: rt.refreshToken },
    });
    expect(logout.statusCode).toBe(204);
    const after = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: bearer(rt.accessToken),
    });
    expect(after.statusCode).toBe(401);
    expect(after.json<{ error: { code: string } }>().error.code).toBe('TOKEN_REVOKED');

    // Next login demands the code.
    const challenge = await login(OWNER_EMAIL);
    expect(challenge.body['status']).toBe('mfa_required');
  });

  it('locks the account after repeated failures, across email spelling variants (H-16)', async () => {
    const variants = [
      OWNER_EMAIL,
      ` ${OWNER_EMAIL}`,
      OWNER_EMAIL.toUpperCase(),
      `${OWNER_EMAIL}\t`,
    ];
    for (let i = 0; i < 5; i++) {
      resetRateLimitIpOnly();
      const res = await login(variants[i % variants.length] ?? OWNER_EMAIL, 'wrong-password-zz1');
      expect(res.status).toBe(401);
    }
    const locked = await login(OWNER_EMAIL);
    expect(locked.status).toBe(429);
    expect((locked.body['error'] as { details: { policy: string } }).details.policy).toBe(
      'auth-login-account',
    );
  });

  it('account deletion revokes the access token at once and evicts its sockets (M-6)', async () => {
    const email = `deleting.${randomUUID()}@example.com`;
    const hash = await app.get(PasswordService).hash(PASSWORD);
    await getPool().sql.unsafe(
      `INSERT INTO users (id, email, password_hash, role, status)
       VALUES ($1::uuid, $2, $3, 'customer', 'active')`,
      [randomUUID(), email, hash],
    );
    const signedIn = await login(email);
    expect(signedIn.status).toBe(200);
    const { accessToken } = signedIn.body['tokens'] as Tokens;
    // Prime the 'active' revocation cache entry: without an explicit
    // revocation marker the deleted user's token would keep passing for its TTL.
    const before = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(accessToken) });
    expect(before.statusCode).toBe(200);

    const subscriber = new Redis(process.env['REDIS_URL'] ?? '', { maxRetriesPerRequest: 1 });
    const messages: string[] = [];
    subscriber.on('message', (_channel: string, raw: string) => {
      messages.push(raw);
    });
    await subscriber.subscribe(REALTIME_CONTROL_CHANNEL);
    try {
      const del = await app.inject({
        method: 'DELETE',
        url: '/v1/me',
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(del.statusCode, del.body).toBe(200);

      const after = await app.inject({
        method: 'GET',
        url: '/v1/me',
        headers: bearer(accessToken),
      });
      expect(after.statusCode).toBe(401);
      expect(after.json<{ error: { code: string } }>().error.code).toBe('TOKEN_REVOKED');

      const sid = claimsOf(accessToken)['sid'];
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !messages.some((m) => m.includes(String(sid)))) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      expect(messages.map((m) => JSON.parse(m) as unknown)).toContainEqual({
        type: 'session_revoked',
        sessionIds: [sid],
      });
    } finally {
      await subscriber.quit();
    }
  });

  it('promoting a budtender to manager makes the next login require MFA (H-15, C-6)', async () => {
    const userId = randomUUID();
    const email = `promoted.${randomUUID()}@example.com`;
    const hash = await app.get(PasswordService).hash(PASSWORD);
    await getPool().sql.unsafe(
      `INSERT INTO users (id, email, password_hash, role, status)
       VALUES ($1::uuid, $2, $3, 'budtender', 'active')`,
      [userId, email, hash],
    );
    const staffId = randomUUID();
    await getPool().sql.unsafe(
      `INSERT INTO dispensary_staff (id, dispensary_id, user_id, role, accepted_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'budtender', now())`,
      [staffId, SEED_IDS.dispensary.mpls, userId],
    );
    const asBudtender = await login(email);
    expect(asBudtender.body['mfaEnrollmentRequired']).toBe(false);

    const owner = signTokenFor(app, { userId: SEED_IDS.user.mplsOwner, role: 'owner' });
    const patch = await app.inject({
      method: 'PATCH',
      url: `/v1/vendor/staff/${staffId}`,
      headers: { ...bearer(owner), 'x-dispensary-id': SEED_IDS.dispensary.mpls },
      payload: { role: 'manager' },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    const rows = await getPool().sql.unsafe<{ role: string }[]>(
      `SELECT role FROM users WHERE id = $1::uuid`,
      [userId],
    );
    expect(rows[0]?.role).toBe('manager');

    const asManager = await login(email);
    expect(asManager.status).toBe(200);
    expect(asManager.body['mfaEnrollmentRequired']).toBe(true);
    // A manager-role, password-only token: exactly what the realtime
    // privileged-role gate refuses on /vendor (apps/realtime
    // session-lifecycle test 'refuses a privileged role without otp').
    const claims = claimsOf((asManager.body['tokens'] as Tokens).accessToken);
    expect(claims).toMatchObject({ role: 'manager', amr: ['pwd'] });
    expect(await vendorProbe((asManager.body['tokens'] as Tokens).accessToken)).toEqual({
      status: 403,
      code: 'MFA_ENROLLMENT_REQUIRED',
    });
  });

  it('a driver who accepts a manager invite must enroll in MFA and can (H-15, C-5)', async () => {
    const userId = randomUUID();
    const email = `driver.mgr.${randomUUID()}@example.com`;
    const hash = await app.get(PasswordService).hash(PASSWORD);
    await getPool().sql.unsafe(
      `INSERT INTO users (id, email, password_hash, role, status)
       VALUES ($1::uuid, $2, $3, 'driver', 'active')`,
      [userId, email, hash],
    );
    await getPool().sql.unsafe(
      `INSERT INTO dispensary_staff (dispensary_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'manager')`,
      [SEED_IDS.dispensary.mpls, userId],
    );

    // A pending invite grants nothing yet, so it does not force enrollment.
    const beforeAccept = await login(email);
    expect(beforeAccept.status).toBe(200);
    expect(beforeAccept.body['mfaEnrollmentRequired']).toBe(false);
    const accept = await app.inject({
      method: 'POST',
      url: `/v1/me/dispensaries/${SEED_IDS.dispensary.mpls}/accept-invite`,
      headers: {
        authorization: `Bearer ${(beforeAccept.body['tokens'] as Tokens).accessToken}`,
      },
    });
    expect(accept.statusCode, accept.body).toBe(200);

    // The global role stays `driver`; the accepted manager seat is what
    // requires a second factor.
    const asManager = await login(email);
    expect(asManager.status).toBe(200);
    expect(asManager.body['mfaEnrollmentRequired']).toBe(true);
    const tokens = asManager.body['tokens'] as Tokens;
    expect(claimsOf(tokens.accessToken)).toMatchObject({ role: 'driver', amr: ['pwd'] });
    expect(await vendorProbe(tokens.accessToken)).toEqual({
      status: 403,
      code: 'MFA_ENROLLMENT_REQUIRED',
    });

    const setup = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/setup',
      headers: bearer(tokens.accessToken),
      payload: { currentPassword: PASSWORD },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const { secretBase32 } = setup.json<{ secretBase32: string }>();
    const confirm = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/confirm',
      headers: bearer(tokens.accessToken),
      payload: { code: speakeasy.totp({ secret: secretBase32, encoding: 'base32' }) },
    });
    expect(confirm.statusCode, confirm.body).toBe(200);
    const enrolled = confirm.json<{ tokens: Tokens }>().tokens;
    expect(claimsOf(enrolled.accessToken)['amr']).toEqual(['pwd', 'otp']);
    expect((await vendorProbe(enrolled.accessToken)).code).not.toBe('MFA_ENROLLMENT_REQUIRED');
  });

  /**
   * The IP limiter (5/min) would trip first in this loop; the account lock
   * is what we are testing, so clear only the per-request buckets. The
   * account failure counter lives under a different key prefix and is kept.
   */
  function resetRateLimitIpOnly(): void {
    const store = app.get<unknown>(RATE_LIMIT_STORE);
    if (!(store instanceof MemoryRateLimitStore)) return;
    const entries = (store as unknown as { readonly entries: Map<string, unknown> }).entries;
    for (const key of [...entries.keys()]) {
      if (key.startsWith('rl:')) entries.delete(key);
    }
  }
});
