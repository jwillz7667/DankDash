/**
 * Migration 0033 + the auth-platform repository methods (audit 2026-12-02:
 * H-15, L-4, L-5, L-6, L-14, M-29, C-6). Every concurrency claim here is
 * exercised with real overlapping transactions against Postgres.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DispensaryStaffRepository,
  SessionsRepository,
  UsersRepository,
  newId,
  stableUuid,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const STP = stableUuid('dispensary', 'stp');
const MG = stableUuid('dispensary', 'mg');

async function makeUser(tag: string): Promise<string> {
  const users = new UsersRepository(getPool().db);
  const u = await users.create({
    email: `${tag}.${newId()}@auth-platform.test`,
    passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$placeholder',
    role: 'customer',
    status: 'pending_kyc',
  });
  return u.id;
}

function hash(seed: number): Uint8Array {
  const h = new Uint8Array(32);
  h[0] = seed;
  h[1] = Math.floor(Math.random() * 256);
  h[2] = Math.floor(Math.random() * 256);
  h[3] = Math.floor(Math.random() * 256);
  return h;
}

describe('auth-platform repositories (migration 0033)', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 60_000);

  describe('sessions.amr', () => {
    it('defaults to {pwd}, stores {pwd,otp}, and rejects unknown methods', async () => {
      const sessions = new SessionsRepository(getPool().db);
      const userId = await makeUser('amr');
      const plain = await sessions.create({
        userId,
        familyId: newId(),
        refreshTokenHash: hash(1),
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(plain.amr).toEqual(['pwd']);
      const mfa = await sessions.create({
        userId,
        familyId: newId(),
        refreshTokenHash: hash(2),
        expiresAt: new Date(Date.now() + 60_000),
        amr: ['pwd', 'otp'],
      });
      expect(mfa.amr).toEqual(['pwd', 'otp']);
      await expect(
        sessions.create({
          userId,
          familyId: newId(),
          refreshTokenHash: hash(3),
          expiresAt: new Date(Date.now() + 60_000),
          amr: ['sms'],
        }),
      ).rejects.toThrow();
    });

    it('concurrent rotations of one token: exactly one successor, the other gets null', async () => {
      const sessions = new SessionsRepository(getPool().db);
      const userId = await makeUser('race');
      const familyId = newId();
      const first = await sessions.create({
        userId,
        familyId,
        refreshTokenHash: hash(4),
        expiresAt: new Date(Date.now() + 60_000),
      });
      const attempt = (seed: number) =>
        sessions.rotate({
          predecessorId: first.id,
          successor: {
            userId,
            familyId,
            refreshTokenHash: hash(seed),
            expiresAt: new Date(Date.now() + 60_000),
          },
        });
      const results = await Promise.all([attempt(5), attempt(6), attempt(7)]);
      expect(results.filter((r) => r !== null)).toHaveLength(1);
      expect(results.filter((r) => r === null)).toHaveLength(2);
      const ids = await sessions.listIdsForFamily(familyId);
      expect(ids).toHaveLength(2); // predecessor + the single successor
    });

    it('revokeAllForUser returns the revoked ids; findRevocationState reflects them', async () => {
      const sessions = new SessionsRepository(getPool().db);
      const userId = await makeUser('revoke');
      const s = await sessions.create({
        userId,
        familyId: newId(),
        refreshTokenHash: hash(8),
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(await sessions.findRevocationState(s.id)).toEqual({ userId, revoked: false });
      expect(await sessions.revokeAllForUser(userId)).toEqual([s.id]);
      expect(await sessions.findRevocationState(s.id)).toEqual({ userId, revoked: true });
      expect(await sessions.findRevocationState(newId())).toBeNull();
    });
  });

  describe('users MFA columns', () => {
    it('pending secret → activate (conditional on ciphertext and expiry)', async () => {
      const users = new UsersRepository(getPool().db);
      const id = await makeUser('mfa');
      const encA = Buffer.from('pending-secret-a');
      const encB = Buffer.from('pending-secret-b');
      const now = new Date();
      await users.setPendingMfaSecret(id, encA, new Date(now.getTime() + 600_000));
      // A different ciphertext (a concurrent /setup replaced it) does not activate.
      expect(await users.activatePendingMfa(id, encB, 100, now)).toBeNull();
      const activated = await users.activatePendingMfa(id, encA, 100, now);
      expect(activated?.mfaEnabled).toBe(true);
      expect(Buffer.from(activated!.mfaSecretEnc!).toString()).toBe('pending-secret-a');
      expect(activated?.mfaPendingSecretEnc).toBeNull();
      expect(activated?.mfaLastUsedStep).toBe(100);
      // Enrolled: a new pending secret cannot be staged.
      expect(await users.setPendingMfaSecret(id, encB, new Date(now.getTime() + 1))).toBeNull();
    });

    it('expired pending secret cannot be activated', async () => {
      const users = new UsersRepository(getPool().db);
      const id = await makeUser('mfa-exp');
      const enc = Buffer.from('expired');
      const now = new Date();
      await users.setPendingMfaSecret(id, enc, new Date(now.getTime() - 1));
      expect(await users.activatePendingMfa(id, enc, 1, now)).toBeNull();
    });

    it('consumeMfaStep: replays and concurrent duplicates lose', async () => {
      const users = new UsersRepository(getPool().db);
      const id = await makeUser('mfa-step');
      const enc = Buffer.from('s');
      const now = new Date();
      await users.setPendingMfaSecret(id, enc, new Date(now.getTime() + 600_000));
      await users.activatePendingMfa(id, enc, 10, now);
      expect(await users.consumeMfaStep(id, 10)).toBe(false); // same step as enrollment
      expect(await users.consumeMfaStep(id, 9)).toBe(false); // older
      const raced = await Promise.all([
        users.consumeMfaStep(id, 11),
        users.consumeMfaStep(id, 11),
        users.consumeMfaStep(id, 11),
      ]);
      expect(raced.filter(Boolean)).toHaveLength(1);
      const cleared = await users.clearMfa(id);
      expect(cleared?.mfaEnabled).toBe(false);
      expect(cleared?.mfaSecretEnc).toBeNull();
      expect(cleared?.mfaLastUsedStep).toBeNull();
    });

    it('rejects a half-set pending enrollment at the DB tier', async () => {
      const id = await makeUser('mfa-check');
      await expect(
        getPool().sql.unsafe(
          `UPDATE users SET mfa_pending_secret_enc = '\\x00'::bytea WHERE id = $1::uuid`,
          [id],
        ),
      ).rejects.toThrow(/users_mfa_pending_consistent/u);
    });
  });

  describe('markKycVerified (L-4)', () => {
    it('requires the matching inquiry ref and applies DOB + verification atomically', async () => {
      const users = new UsersRepository(getPool().db);
      const id = await makeUser('kyc');
      await users.update(id, { kycProvider: 'persona', kycProviderRef: 'inq_current' });
      expect(
        await users.markKycVerified(id, {
          provider: 'persona',
          providerRef: 'inq_stale',
          dateOfBirth: '1990-01-01',
        }),
      ).toBeNull();
      const untouched = await users.findById(id);
      expect(untouched?.kycVerifiedAt).toBeNull();
      expect(untouched?.status).toBe('pending_kyc');

      const ok = await users.markKycVerified(id, {
        provider: 'persona',
        providerRef: 'inq_current',
        dateOfBirth: '1990-01-01',
      });
      expect(ok?.status).toBe('active');
      expect(ok?.dateOfBirth).toBe('1990-01-01');
      expect(ok?.kycVerifiedAt).not.toBeNull();
    });

    it('never reactivates a suspended or banned account', async () => {
      const users = new UsersRepository(getPool().db);
      for (const status of ['suspended', 'banned'] as const) {
        const id = await makeUser(`kyc-${status}`);
        await users.update(id, { kycProviderRef: 'inq_x', status });
        const res = await users.markKycVerified(id, {
          provider: 'persona',
          providerRef: 'inq_x',
          dateOfBirth: '1990-01-01',
        });
        expect(res?.status).toBe(status);
      }
    });
  });

  describe('promoteRole', () => {
    it('promotes only from the allowed set and never touches others', async () => {
      const users = new UsersRepository(getPool().db);
      const id = await makeUser('promote');
      expect((await users.promoteRole(id, 'manager', ['customer', 'budtender']))?.role).toBe(
        'manager',
      );
      // Already manager: not in the from-set for a budtender promotion.
      expect(await users.promoteRole(id, 'budtender', ['customer'])).toBeNull();
      await users.update(id, { role: 'admin' });
      expect(await users.promoteRole(id, 'owner', ['customer', 'budtender', 'manager'])).toBeNull();
      expect((await users.findById(id))?.role).toBe('admin');
    });
  });

  describe('dispensary_staff provisioning', () => {
    it('reinvite UPDATEs a removed row instead of inserting (M-29)', async () => {
      const staff = new DispensaryStaffRepository(getPool().db);
      const userId = await makeUser('reinvite');
      const inviter = await makeUser('inviter');
      const row = await staff.invite({ dispensaryId: STP, userId, role: 'budtender' });
      await staff.acceptInvite(STP, userId, new Date());
      await staff.remove(row.id, new Date());
      const again = await staff.reinvite(row.id, {
        role: 'manager',
        invitedBy: inviter,
        invitedAt: new Date(),
      });
      expect(again?.id).toBe(row.id);
      expect(again?.role).toBe('manager');
      expect(again?.removedAt).toBeNull();
      expect(again?.acceptedAt).toBeNull();
      // Active rows are not clobbered.
      expect(
        await staff.reinvite(row.id, { role: 'owner', invitedBy: inviter, invitedAt: new Date() }),
      ).toBeNull();
    });

    it('acceptInvite is single-shot and refuses removed rows', async () => {
      const staff = new DispensaryStaffRepository(getPool().db);
      const userId = await makeUser('accept');
      const row = await staff.invite({ dispensaryId: STP, userId, role: 'budtender' });
      const first = await staff.acceptInvite(STP, userId, new Date());
      expect(first?.acceptedAt).not.toBeNull();
      expect(await staff.acceptInvite(STP, userId, new Date())).toBeNull();
      await staff.remove(row.id, new Date());
      expect(await staff.acceptInvite(STP, userId, new Date())).toBeNull();
    });

    it('upsertAcceptedOwner inserts, then revives/promotes an existing row', async () => {
      const staff = new DispensaryStaffRepository(getPool().db);
      const userId = await makeUser('owner-attach');
      const row = await staff.invite({ dispensaryId: MG, userId, role: 'budtender' });
      await staff.remove(row.id, new Date());
      const owner = await staff.upsertAcceptedOwner({
        dispensaryId: MG,
        userId,
        invitedBy: null,
        at: new Date(),
      });
      expect(owner.id).toBe(row.id);
      expect(owner.role).toBe('owner');
      expect(owner.removedAt).toBeNull();
      expect(owner.acceptedAt).not.toBeNull();
    });

    it('mutateWithOwnerGuard keeps one accepted owner under concurrent demotions (L-14)', async () => {
      const pool = getPool();
      const staff = new DispensaryStaffRepository(pool.db);
      const dispensaryId = newId();
      await pool.sql.unsafe(
        `INSERT INTO dispensaries (id, legal_name, license_number, license_type, license_issued_at,
           license_expires_at, address_line1, city, region, postal_code, location, delivery_polygon,
           hours_json)
         SELECT $1::uuid, legal_name || ' guard', license_number || '-guard-' || substr($1::text, 1, 8),
           license_type, license_issued_at, license_expires_at, address_line1, city, region,
           postal_code, location, delivery_polygon, hours_json
         FROM dispensaries WHERE id = $2::uuid`,
        [dispensaryId, STP],
      );
      const a = await makeUser('owner-a');
      const b = await makeUser('owner-b');
      const rowA = await staff.upsertAcceptedOwner({
        dispensaryId,
        userId: a,
        invitedBy: null,
        at: new Date(),
      });
      const rowB = await staff.upsertAcceptedOwner({
        dispensaryId,
        userId: b,
        invitedBy: null,
        at: new Date(),
      });

      const results = await Promise.all([
        staff.mutateWithOwnerGuard(
          dispensaryId,
          rowA.id,
          { kind: 'role', role: 'manager' },
          { staffRole: 'owner' },
        ),
        staff.mutateWithOwnerGuard(
          dispensaryId,
          rowB.id,
          { kind: 'remove', at: new Date() },
          { staffRole: 'owner' },
        ),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['last_owner', 'ok']);
      const owners = await staff.countActiveByRole(dispensaryId, 'owner');
      expect(owners).toBe(1);

      expect(
        (
          await staff.mutateWithOwnerGuard(
            dispensaryId,
            newId(),
            { kind: 'role', role: 'manager' },
            { staffRole: 'owner' },
          )
        ).status,
      ).toBe('not_found');
    });

    it('mutateWithOwnerGuard re-checks the owner-only rule on the locked row (L-14)', async () => {
      const pool = getPool();
      const staff = new DispensaryStaffRepository(pool.db);
      const dispensaryId = newId();
      await pool.sql.unsafe(
        `INSERT INTO dispensaries (id, legal_name, license_number, license_type, license_issued_at,
           license_expires_at, address_line1, city, region, postal_code, location, delivery_polygon,
           hours_json)
         SELECT $1::uuid, legal_name || ' rule', license_number || '-rule-' || substr($1::text, 1, 8),
           license_type, license_issued_at, license_expires_at, address_line1, city, region,
           postal_code, location, delivery_polygon, hours_json
         FROM dispensaries WHERE id = $2::uuid`,
        [dispensaryId, STP],
      );
      await staff.upsertAcceptedOwner({
        dispensaryId,
        userId: await makeUser('rule-owner'),
        invitedBy: null,
        at: new Date(),
      });
      const member = await staff.invite({
        dispensaryId,
        userId: await makeUser('rule-member'),
        role: 'budtender',
      });

      // An owner promotes the member to owner while a manager's demotion,
      // checked against the stale 'budtender' role, is queued behind it.
      const results = await Promise.all([
        staff.mutateWithOwnerGuard(
          dispensaryId,
          member.id,
          { kind: 'role', role: 'owner' },
          { staffRole: 'owner' },
        ),
        staff.mutateWithOwnerGuard(
          dispensaryId,
          member.id,
          { kind: 'remove', at: new Date() },
          { staffRole: 'manager' },
        ),
      ]);
      // The two serialize on the row lock. Either the manager's removal ran
      // first (legitimately, on a budtender row; the promotion then finds no
      // active row), or the promotion ran first and the removal, seeing an
      // owner row under the lock, is refused. Never both 'ok'.
      const [row] = await pool.sql.unsafe<{ role: string; removed_at: Date | null }[]>(
        `SELECT role, removed_at FROM dispensary_staff WHERE id = $1::uuid`,
        [member.id],
      );
      const statuses = results.map((r) => r.status);
      if (statuses[0] === 'ok') {
        expect(statuses[1]).toBe('forbidden');
        expect(row).toMatchObject({ role: 'owner', removed_at: null });
      } else {
        expect(statuses).toEqual(['not_found', 'ok']);
        expect(row?.removed_at).not.toBeNull();
      }

      // Deterministic: a manager can never touch an owner row.
      const owner = await staff.invite({
        dispensaryId,
        userId: await makeUser('rule-owner-2'),
        role: 'owner',
      });
      for (const mutation of [
        { kind: 'role', role: 'budtender' } as const,
        { kind: 'remove', at: new Date() } as const,
      ]) {
        expect(
          (
            await staff.mutateWithOwnerGuard(dispensaryId, owner.id, mutation, {
              staffRole: 'manager',
            })
          ).status,
        ).toBe('forbidden');
      }
    });
  });
});
