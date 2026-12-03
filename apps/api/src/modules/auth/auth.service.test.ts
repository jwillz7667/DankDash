/**
 * Unit tests for AuthService.
 *
 * Real PasswordService (minimum argon2 cost), real JwtService (RSA), real
 * RefreshTokenService and MfaService over in-memory repositories, and the
 * real AuthAttemptLimiter over the in-memory rate-limit store. Covers the
 * audit fixes: H-15 (amr + mfaEnrollmentRequired), H-16 (per-account
 * lockout), L-5 (re-auth on MFA changes, confirm mints a new MFA session),
 * L-6 (uniform argon2 work; lost refresh race = reuse) and M-6 (revocation
 * reported for every revoked session).
 */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  createEncryptionService,
  type DispensaryStaffMember,
  type SessionsRepository,
  type UsersRepository,
  type User,
} from '@dankdash/db';
import { AuthError, RateLimitError, type ConflictError } from '@dankdash/types';
import { EventEmitter2 } from '@nestjs/event-emitter';
import speakeasy from 'speakeasy';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRateLimitStore } from '../../common/rate-limit/rate-limit-store.js';
import { AuthAttemptLimiter, MAX_FAILURES } from './auth-attempt-limiter.js';
import { CurrentPasswordInvalidError } from './auth.errors.js';
import { AuthService } from './auth.service.js';
import { JwtService, SOCKET_TICKET_AUDIENCE } from './jwt/jwt.service.js';
import { RefreshTokenService } from './jwt/refresh-token.service.js';
import { MfaService } from './mfa/mfa.service.js';
import { PasswordService } from './password/password.service.js';
import { InMemorySessions } from './testing/in-memory-sessions.js';
import { InMemoryUsers, makeTestUser } from './testing/in-memory-users.js';
import { USER_REGISTERED_EVENT, type UserRegisteredEvent } from './user-registered.events.js';

const FIXED_NOW = new Date('2026-05-18T12:00:00.000Z');
const ACCESS_TTL_SECONDS = 900;
const REFRESH_TTL_SECONDS = 2_592_000;
const SECRET = 'JBSWY3DPEHPK3PXP';
const PASSWORD = 'correct horse battery 1';

interface Rig {
  readonly service: AuthService;
  readonly users: InMemoryUsers;
  readonly sessions: InMemorySessions;
  readonly password: PasswordService;
  readonly jwt: JwtService;
  readonly events: EventEmitter2;
  readonly revoked: string[];
  readonly clock: { now: Date };
  /** Staff memberships the service sees for any user id. */
  readonly staff: Array<Pick<DispensaryStaffMember, 'userId' | 'role' | 'acceptedAt'>>;
}

const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 });

function makeRig(): Rig {
  const users = new InMemoryUsers();
  const sessions = new InMemorySessions();
  const clock = { now: FIXED_NOW };
  const encryption = createEncryptionService({ masterKey: new Uint8Array(randomBytes(32)) });
  const password = new PasswordService({
    pepper: 'a'.repeat(32),
    hashOptions: { memoryCost: 8, timeCost: 1, parallelism: 1, hashLength: 32 },
  });
  const jwt = new JwtService({
    privateKeyPem: KEYS.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    publicKeyPem: KEYS.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    accessTtlSeconds: ACCESS_TTL_SECONDS,
  });
  const revoked: string[] = [];
  const refresh = new RefreshTokenService(
    sessions as unknown as SessionsRepository,
    { refreshTtlSeconds: REFRESH_TTL_SECONDS, clock: () => clock.now },
    {
      markRevoked: (ids) => {
        revoked.push(...ids);
        return Promise.resolve();
      },
    },
  );
  const limiter = new AuthAttemptLimiter(new MemoryRateLimitStore(() => clock.now.getTime()));
  const mfa = new MfaService(users as unknown as UsersRepository, encryption, limiter, {
    clock: () => clock.now,
    secretFactory: () => ({ base32: SECRET }),
  });
  const events = new EventEmitter2();
  const staff: Rig['staff'] = [];
  const service = new AuthService(
    users as unknown as UsersRepository,
    password,
    jwt,
    refresh,
    mfa,
    events,
    limiter,
    {
      listActiveForUser: (userId) =>
        Promise.resolve(
          staff.filter((m) => m.userId === userId) as unknown as readonly DispensaryStaffMember[],
        ),
    },
    { accessTtlSeconds: ACCESS_TTL_SECONDS, clock: () => clock.now },
  );
  return { service, users, sessions, password, jwt, events, revoked, clock, staff };
}

async function seedUser(rig: Rig, overrides: Partial<User> = {}): Promise<User> {
  const hash = await rig.password.hash(PASSWORD);
  return rig.users.put(
    makeTestUser({ id: 'u1', email: 'jane@example.com', passwordHash: hash, ...overrides }),
  );
}

function codeAt(time: Date): string {
  return speakeasy.totp({
    secret: SECRET,
    encoding: 'base32',
    time: Math.floor(time.getTime() / 1000),
  });
}

async function enrollMfa(rig: Rig): Promise<void> {
  await rig.service.startMfaEnrollment('u1', PASSWORD);
  await rig.service.confirmMfaEnrollment(
    { userId: 'u1', sessionId: 'none' },
    codeAt(rig.clock.now),
  );
  rig.clock.now = new Date(rig.clock.now.getTime() + 30_000);
}

describe('AuthService.register', () => {
  it('creates a pending_kyc customer and mints a password-only session', async () => {
    const rig = makeRig();
    const result = await rig.service.register({
      email: 'new@example.com',
      password: 'sufficient-length-1',
      dateOfBirth: '1990-05-01',
      firstName: 'New',
      lastName: 'User',
    });
    expect(result.user.status).toBe('pending_kyc');
    expect(result.tokens.accessTokenExpiresAt).toBe(
      new Date(FIXED_NOW.getTime() + ACCESS_TTL_SECONDS * 1000).toISOString(),
    );
    expect(rig.jwt.verifyAccessToken(result.tokens.accessToken).amr).toEqual(['pwd']);
    const row = rig.users.rows.get(result.user.id);
    expect(row?.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(rig.users.lastLoginAt).toEqual(FIXED_NOW);
  });

  it('emits USER_REGISTERED_EVENT', async () => {
    const rig = makeRig();
    const emitted: UserRegisteredEvent[] = [];
    rig.events.on(USER_REGISTERED_EVENT, (e: UserRegisteredEvent) => emitted.push(e));
    const result = await rig.service.register({
      email: 'w@example.com',
      password: 'sufficient-length-1',
      dateOfBirth: '1990-05-01',
      firstName: 'Wanda',
      lastName: 'W',
    });
    expect(emitted[0]).toMatchObject({ userId: result.user.id, firstName: 'Wanda' });
  });

  it('translates a unique violation into an enumeration-safe ConflictError', async () => {
    const rig = makeRig();
    rig.users.uniqueViolation = true;
    const err = await rig.service
      .register({
        email: 'taken@example.com',
        password: 'sufficient-length-1',
        dateOfBirth: '1990-05-01',
        firstName: 'A',
        lastName: 'B',
      })
      .catch((e: unknown) => e);
    expect((err as ConflictError).code).toBe('ACCOUNT_ALREADY_REGISTERED');
    expect((err as ConflictError).message).toMatch(/email or phone/iu);
  });
});

describe('AuthService.login', () => {
  it('customer without MFA: authenticated, amr [pwd], no enrollment required', async () => {
    const rig = makeRig();
    await seedUser(rig);
    const res = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    expect(res.status).toBe('authenticated');
    if (res.status !== 'authenticated') return;
    expect(res.mfaEnrollmentRequired).toBe(false);
    expect(rig.jwt.verifyAccessToken(res.tokens.accessToken).amr).toEqual(['pwd']);
  });

  it.each(['manager', 'owner', 'admin', 'superadmin'] as const)(
    'privileged %s without MFA: tokens carry amr [pwd] and mfaEnrollmentRequired',
    async (role) => {
      const rig = makeRig();
      await seedUser(rig, { role, status: 'active' });
      const res = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
      if (res.status !== 'authenticated') throw new TypeError('expected authenticated');
      expect(res.mfaEnrollmentRequired).toBe(true);
      expect(rig.jwt.verifyAccessToken(res.tokens.accessToken).amr).toEqual(['pwd']);
    },
  );

  it('budtender is not a privileged role', async () => {
    const rig = makeRig();
    await seedUser(rig, { role: 'budtender', status: 'active' });
    const res = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    if (res.status !== 'authenticated') throw new TypeError('expected authenticated');
    expect(res.mfaEnrollmentRequired).toBe(false);
  });

  it.each(['manager', 'owner'] as const)(
    'a driver holding an accepted %s membership must enroll (H-15/C-5)',
    async (staffRole) => {
      const rig = makeRig();
      await seedUser(rig, { role: 'driver', status: 'active' });
      rig.staff.push({ userId: 'u1', role: staffRole, acceptedAt: FIXED_NOW });
      const res = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
      if (res.status !== 'authenticated') throw new TypeError('expected authenticated');
      expect(res.mfaEnrollmentRequired).toBe(true);
    },
  );

  it('a pending privileged invite or a budtender membership does not require enrollment', async () => {
    const rig = makeRig();
    await seedUser(rig, { role: 'driver', status: 'active' });
    rig.staff.push(
      { userId: 'u1', role: 'manager', acceptedAt: null },
      { userId: 'u1', role: 'budtender', acceptedAt: FIXED_NOW },
      { userId: 'someone-else', role: 'owner', acceptedAt: FIXED_NOW },
    );
    const res = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    if (res.status !== 'authenticated') throw new TypeError('expected authenticated');
    expect(res.mfaEnrollmentRequired).toBe(false);
  });

  it('MFA enrolled: challenge without a code, amr [pwd,otp] with one, replay refused', async () => {
    const rig = makeRig();
    await seedUser(rig, { role: 'owner', status: 'active' });
    await enrollMfa(rig);
    const challenge = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    expect(challenge.status).toBe('mfa_required');
    const code = codeAt(rig.clock.now);
    const ok = await rig.service.login({
      email: 'jane@example.com',
      password: PASSWORD,
      mfaCode: code,
    });
    if (ok.status !== 'authenticated') throw new TypeError('expected authenticated');
    expect(ok.mfaEnrollmentRequired).toBe(false);
    expect(rig.jwt.verifyAccessToken(ok.tokens.accessToken).amr).toEqual(['pwd', 'otp']);
    await expect(
      rig.service.login({ email: 'jane@example.com', password: PASSWORD, mfaCode: code }),
    ).rejects.toMatchObject({ code: 'MFA_CODE_INVALID' });
  });

  it('rejects wrong password, unknown, banned, suspended and deleted accounts identically', async () => {
    const rig = makeRig();
    await seedUser(rig);
    rig.users.put(
      makeTestUser({
        id: 'b',
        email: 'b@example.com',
        passwordHash: await rig.password.hash(PASSWORD),
        status: 'banned',
      }),
    );
    rig.users.put(
      makeTestUser({
        id: 's',
        email: 's@example.com',
        passwordHash: await rig.password.hash(PASSWORD),
        status: 'suspended',
      }),
    );
    rig.users.put(
      makeTestUser({
        id: 'd',
        email: 'd@example.com',
        passwordHash: 'account-deleted:no-login',
        deletedAt: new Date(),
      }),
    );
    const attempts = [
      { email: 'jane@example.com', password: 'wrong password 1' },
      { email: 'nobody@example.com', password: PASSWORD },
      { email: 'b@example.com', password: PASSWORD },
      { email: 's@example.com', password: PASSWORD },
      { email: 'd@example.com', password: PASSWORD },
    ];
    for (const a of attempts) {
      const err = await rig.service.login(a).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).code).toBe('INVALID_CREDENTIALS');
    }
  });

  it('runs exactly one argon2 operation on every rejection path (L-6 timing)', async () => {
    const rig = makeRig();
    await seedUser(rig, { status: 'banned' });
    rig.users.put(
      makeTestUser({
        id: 'd',
        email: 'd@example.com',
        passwordHash: 'account-deleted:no-login',
        deletedAt: new Date(),
      }),
    );
    const verify = vi.spyOn(rig.password, 'verify');
    const hash = vi.spyOn(rig.password, 'hash');
    for (const email of ['jane@example.com', 'd@example.com', 'ghost@example.com']) {
      verify.mockClear();
      hash.mockClear();
      await rig.service.login({ email, password: PASSWORD }).catch(() => undefined);
      expect(verify.mock.calls.length + hash.mock.calls.length).toBe(1);
    }
    // The banned account's real hash IS verified (same cost as a live account).
    verify.mockClear();
    await rig.service
      .login({ email: 'jane@example.com', password: PASSWORD })
      .catch(() => undefined);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it(`locks the account after ${String(MAX_FAILURES)} failures, also for unknown emails (H-16)`, async () => {
    const rig = makeRig();
    await seedUser(rig);
    for (let i = 0; i < MAX_FAILURES; i++) {
      await rig.service
        .login({ email: 'jane@example.com', password: 'nope nope 1' })
        .catch(() => undefined);
      await rig.service
        .login({ email: 'ghost@example.com', password: 'nope nope 1' })
        .catch(() => undefined);
    }
    await expect(
      rig.service.login({ email: 'jane@example.com', password: PASSWORD }),
    ).rejects.toBeInstanceOf(RateLimitError);
    // Normalized key: whitespace / case variants share the lock.
    await expect(
      rig.service.login({ email: ' JANE@example.com ', password: PASSWORD }),
    ).rejects.toBeInstanceOf(RateLimitError);
    await expect(
      rig.service.login({ email: 'ghost@example.com', password: PASSWORD }),
    ).rejects.toBeInstanceOf(RateLimitError);
    rig.clock.now = new Date(FIXED_NOW.getTime() + 16 * 60_000);
    await expect(
      rig.service.login({ email: 'jane@example.com', password: PASSWORD }),
    ).resolves.toMatchObject({ status: 'authenticated' });
  });

  it('a successful login resets the failure counter', async () => {
    const rig = makeRig();
    await seedUser(rig);
    for (let i = 0; i < MAX_FAILURES - 1; i++) {
      await rig.service
        .login({ email: 'jane@example.com', password: 'nope nope 1' })
        .catch(() => undefined);
    }
    await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    for (let i = 0; i < MAX_FAILURES - 1; i++) {
      await rig.service
        .login({ email: 'jane@example.com', password: 'nope nope 1' })
        .catch(() => undefined);
    }
    await expect(
      rig.service.login({ email: 'jane@example.com', password: PASSWORD }),
    ).resolves.toMatchObject({ status: 'authenticated' });
  });
});

describe('AuthService.refreshTokens', () => {
  it('preserves the session amr across refresh', async () => {
    const rig = makeRig();
    await seedUser(rig, { role: 'owner', status: 'active' });
    const login = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    if (login.status !== 'authenticated') throw new TypeError('expected authenticated');
    const refreshed = await rig.service.refreshTokens(login.tokens.refreshToken);
    expect(rig.jwt.verifyAccessToken(refreshed.tokens.accessToken).amr).toEqual(['pwd']);

    await enrollMfa(rig);
    const mfaLogin = await rig.service.login({
      email: 'jane@example.com',
      password: PASSWORD,
      mfaCode: codeAt(rig.clock.now),
    });
    if (mfaLogin.status !== 'authenticated') throw new TypeError('expected authenticated');
    const again = await rig.service.refreshTokens(mfaLogin.tokens.refreshToken);
    expect(rig.jwt.verifyAccessToken(again.tokens.accessToken).amr).toEqual(['pwd', 'otp']);
  });

  it('reuse burns the family and reports every session as revoked', async () => {
    const rig = makeRig();
    await seedUser(rig);
    const login = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    if (login.status !== 'authenticated') throw new TypeError('expected authenticated');
    await rig.service.refreshTokens(login.tokens.refreshToken);
    await expect(rig.service.refreshTokens(login.tokens.refreshToken)).rejects.toMatchObject({
      code: 'TOKEN_REVOKED',
    });
    expect(rig.revoked).toHaveLength(2);
  });

  it('refuses deleted or suspended users', async () => {
    const rig = makeRig();
    await seedUser(rig);
    const login = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    if (login.status !== 'authenticated') throw new TypeError('expected authenticated');
    rig.users.put({ ...rig.users.rows.get('u1')!, status: 'suspended' });
    await expect(rig.service.refreshTokens(login.tokens.refreshToken)).rejects.toMatchObject({
      code: 'TOKEN_REVOKED',
    });
  });
});

describe('AuthService.logout', () => {
  it('revokes the family and reports the session ids', async () => {
    const rig = makeRig();
    await seedUser(rig);
    const login = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    if (login.status !== 'authenticated') throw new TypeError('expected authenticated');
    const sid = rig.jwt.verifyAccessToken(login.tokens.accessToken).sid;
    await rig.service.logout(login.tokens.refreshToken);
    expect(rig.revoked).toEqual([sid]);
    await expect(rig.service.logout('unknown')).resolves.toBeUndefined();
  });
});

describe('AuthService MFA management (L-5)', () => {
  it('setup requires the current password and counts failures', async () => {
    const rig = makeRig();
    await seedUser(rig);
    await expect(rig.service.startMfaEnrollment('u1', 'wrong password 1')).rejects.toBeInstanceOf(
      CurrentPasswordInvalidError,
    );
    for (let i = 1; i < MAX_FAILURES; i++) {
      await rig.service.startMfaEnrollment('u1', 'wrong password 1').catch(() => undefined);
    }
    await expect(rig.service.startMfaEnrollment('u1', PASSWORD)).rejects.toBeInstanceOf(
      RateLimitError,
    );
  });

  it('setup returns the server secret with its expiry', async () => {
    const rig = makeRig();
    await seedUser(rig);
    const res = await rig.service.startMfaEnrollment('u1', PASSWORD);
    expect(res.secretBase32).toBe(SECRET);
    expect(res.otpauthUrl).toContain('jane@example.com');
    expect(res.expiresAt).toBe(new Date(FIXED_NOW.getTime() + 10 * 60_000).toISOString());
  });

  it('confirm mints a fresh [pwd,otp] session and revokes the calling one', async () => {
    const rig = makeRig();
    await seedUser(rig, { role: 'manager', status: 'active' });
    const login = await rig.service.login({ email: 'jane@example.com', password: PASSWORD });
    if (login.status !== 'authenticated') throw new TypeError('expected authenticated');
    const oldSid = rig.jwt.verifyAccessToken(login.tokens.accessToken).sid;
    await rig.service.startMfaEnrollment('u1', PASSWORD);
    const confirmed = await rig.service.confirmMfaEnrollment(
      { userId: 'u1', sessionId: oldSid },
      codeAt(rig.clock.now),
    );
    expect(confirmed.user.mfaEnabled).toBe(true);
    const claims = rig.jwt.verifyAccessToken(confirmed.tokens.accessToken);
    expect(claims.amr).toEqual(['pwd', 'otp']);
    expect(claims.sid).not.toBe(oldSid);
    expect(rig.revoked).toContain(oldSid);
    await expect(rig.service.refreshTokens(login.tokens.refreshToken)).rejects.toMatchObject({
      code: 'TOKEN_REVOKED',
    });
  });

  it('disable requires both the code and the password, then revokes every session', async () => {
    const rig = makeRig();
    await seedUser(rig);
    await enrollMfa(rig);
    await rig.service.login({
      email: 'jane@example.com',
      password: PASSWORD,
      mfaCode: codeAt(rig.clock.now),
    });
    rig.clock.now = new Date(rig.clock.now.getTime() + 30_000);
    await expect(
      rig.service.disableMfa('u1', codeAt(rig.clock.now), 'wrong password 1'),
    ).rejects.toBeInstanceOf(CurrentPasswordInvalidError);
    await expect(rig.service.disableMfa('u1', '000000', PASSWORD)).rejects.toMatchObject({
      code: 'MFA_CODE_INVALID',
    });
    await rig.service.disableMfa('u1', codeAt(rig.clock.now), PASSWORD);
    expect(rig.users.rows.get('u1')?.mfaEnabled).toBe(false);
    expect(rig.revoked.length).toBeGreaterThan(0);
    expect([...rig.sessions.rows.values()].every((s) => s.revokedAt !== null)).toBe(true);
  });

  it('verifyMfaCode passes through to MfaService', async () => {
    const rig = makeRig();
    await seedUser(rig);
    await expect(rig.service.verifyMfaCode('u1', '123456')).rejects.toMatchObject({
      code: 'MFA_NOT_ENROLLED',
    });
  });

  it('404s when the user vanished', async () => {
    const rig = makeRig();
    await expect(rig.service.startMfaEnrollment('ghost', PASSWORD)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('AuthService.issueSocketTicket', () => {
  it('signs a 60s socket-audience ticket carrying sid/role/amr and the access exp', () => {
    const rig = makeRig();
    const res = rig.service.issueSocketTicket({
      userId: 'u1',
      sessionId: '01936f3e-1111-7000-8000-000000000001',
      role: 'manager',
      amr: ['pwd', 'otp'],
      tokenExpiresAt: 1_900_000_000,
    });
    expect(res.expiresAt).toBe(new Date(FIXED_NOW.getTime() + 60_000).toISOString());
    // Not usable as an HTTP access token (wrong audience).
    expect(() => rig.jwt.verifyAccessToken(res.ticket)).toThrow(AuthError);
    const payload = JSON.parse(
      Buffer.from(res.ticket.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({
      aud: SOCKET_TICKET_AUDIENCE,
      sub: 'u1',
      role: 'manager',
      amr: ['pwd', 'otp'],
      aexp: 1_900_000_000,
    });
  });
});

describe('AuthService.issueCheckoutSession', () => {
  it('mints a verifiable password-only access token for a live user', async () => {
    const rig = makeRig();
    rig.users.put(makeTestUser({ id: 'user_co', role: 'customer', status: 'active' }));
    const session = await rig.service.issueCheckoutSession('user_co');
    expect(Object.keys(session).sort()).toEqual(['accessToken', 'expiresInSeconds', 'role']);
    const claims = rig.jwt.verifyAccessToken(session.accessToken);
    expect(claims.sub).toBe('user_co');
    expect(claims.amr).toEqual(['pwd']);
  });

  it('carries the issuing session amr so an MFA admin passes the gate (H-15)', async () => {
    const rig = makeRig();
    rig.users.put(makeTestUser({ id: 'admin_co', role: 'admin', status: 'active' }));
    const session = await rig.service.issueCheckoutSession('admin_co', ['pwd', 'otp']);
    expect(rig.jwt.verifyAccessToken(session.accessToken).amr).toEqual(['pwd', 'otp']);
  });

  it('rejects missing, banned, suspended or deleted users', async () => {
    const rig = makeRig();
    rig.users.put(makeTestUser({ id: 'b', status: 'banned' }));
    rig.users.put(makeTestUser({ id: 's', status: 'suspended' }));
    rig.users.put(makeTestUser({ id: 'd', deletedAt: new Date() }));
    for (const id of ['nope', 'b', 's', 'd']) {
      await expect(rig.service.issueCheckoutSession(id)).rejects.toBeInstanceOf(AuthError);
    }
  });
});
