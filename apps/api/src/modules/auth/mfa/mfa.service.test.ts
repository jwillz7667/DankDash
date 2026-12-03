/**
 * MfaService unit tests (L-5): server-generated pending secret, conditional
 * activation, TOTP replay protection, and the per-user failure cap.
 */
import { randomBytes } from 'node:crypto';
import { createEncryptionService, type UsersRepository } from '@dankdash/db';
import { AuthError, ConflictError, RateLimitError } from '@dankdash/types';
import speakeasy from 'speakeasy';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryRateLimitStore } from '../../../common/rate-limit/rate-limit-store.js';
import { AuthAttemptLimiter, MAX_FAILURES } from '../auth-attempt-limiter.js';
import { InMemoryUsers, makeTestUser } from '../testing/in-memory-users.js';
import { MfaService, PENDING_ENROLLMENT_TTL_MS } from './mfa.service.js';

const SECRET = 'JBSWY3DPEHPK3PXP';
const T0 = new Date('2026-05-18T12:00:00.000Z');

function codeAt(time: Date, secret = SECRET): string {
  return speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(time.getTime() / 1000) });
}

describe('MfaService', () => {
  let users: InMemoryUsers;
  let clock: { now: Date };
  let service: MfaService;
  const encryption = createEncryptionService({ masterKey: new Uint8Array(randomBytes(32)) });

  beforeEach(() => {
    users = new InMemoryUsers();
    users.put(makeTestUser({ id: 'u1' }));
    clock = { now: T0 };
    const limiter = new AuthAttemptLimiter(new MemoryRateLimitStore(() => clock.now.getTime()));
    service = new MfaService(users as unknown as UsersRepository, encryption, limiter, {
      clock: () => clock.now,
      secretFactory: () => ({ base32: SECRET }),
    });
  });

  async function enroll(): Promise<void> {
    await service.beginEnrollment({ userId: 'u1', accountLabel: 'jane@example.com' });
    await service.confirmEnrollment({ userId: 'u1', currentCode: codeAt(clock.now) });
  }

  describe('beginEnrollment', () => {
    it('generates the secret server-side and stores it encrypted as pending', async () => {
      const res = await service.beginEnrollment({ userId: 'u1', accountLabel: 'jane@example.com' });
      expect(res.secretBase32).toBe(SECRET);
      expect(res.otpauthUrl).toContain('otpauth://totp/');
      expect(res.expiresAt.getTime()).toBe(T0.getTime() + PENDING_ENROLLMENT_TTL_MS);
      const row = users.rows.get('u1');
      expect(row?.mfaEnabled).toBe(false);
      expect(row?.mfaPendingSecretEnc).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(row!.mfaPendingSecretEnc!).toString('utf8')).not.toContain(SECRET);
    });

    it('409s when MFA is already enabled', async () => {
      await enroll();
      await expect(
        service.beginEnrollment({ userId: 'u1', accountLabel: 'x' }),
      ).rejects.toMatchObject({ code: 'MFA_ALREADY_ENROLLED' });
    });
  });

  describe('confirmEnrollment', () => {
    it('activates the pending secret and records the accepted step', async () => {
      await service.beginEnrollment({ userId: 'u1', accountLabel: 'x' });
      const user = await service.confirmEnrollment({ userId: 'u1', currentCode: codeAt(T0) });
      expect(user.mfaEnabled).toBe(true);
      expect(user.mfaPendingSecretEnc).toBeNull();
      expect(user.mfaLastUsedStep).toBe(Math.floor(T0.getTime() / 30_000));
    });

    it('rejects a code that does not match the pending secret', async () => {
      await service.beginEnrollment({ userId: 'u1', accountLabel: 'x' });
      await expect(
        service.confirmEnrollment({ userId: 'u1', currentCode: codeAt(T0, 'GEZDGNBVGY3TQOJQ') }),
      ).rejects.toMatchObject({ code: 'MFA_CODE_INVALID' });
      expect(users.rows.get('u1')?.mfaEnabled).toBe(false);
    });

    it('requires a started, unexpired enrollment', async () => {
      await expect(
        service.confirmEnrollment({ userId: 'u1', currentCode: codeAt(T0) }),
      ).rejects.toMatchObject({ code: 'MFA_ENROLLMENT_NOT_STARTED' });
      await service.beginEnrollment({ userId: 'u1', accountLabel: 'x' });
      clock.now = new Date(T0.getTime() + PENDING_ENROLLMENT_TTL_MS + 1);
      await expect(
        service.confirmEnrollment({ userId: 'u1', currentCode: codeAt(clock.now) }),
      ).rejects.toBeInstanceOf(ConflictError);
    });
  });

  describe('verifyCode', () => {
    it('accepts a fresh code once and rejects its replay', async () => {
      await enroll();
      const next = new Date(T0.getTime() + 30_000);
      clock.now = next;
      await expect(
        service.verifyCode({ userId: 'u1', code: codeAt(next) }),
      ).resolves.toBeUndefined();
      await expect(service.verifyCode({ userId: 'u1', code: codeAt(next) })).rejects.toMatchObject({
        code: 'MFA_CODE_INVALID',
      });
    });

    it('rejects the code already used to confirm enrollment', async () => {
      await enroll();
      await expect(service.verifyCode({ userId: 'u1', code: codeAt(T0) })).rejects.toBeInstanceOf(
        AuthError,
      );
    });

    it('rejects a code for an older step after a newer one was accepted', async () => {
      await enroll();
      clock.now = new Date(T0.getTime() + 60_000);
      await service.verifyCode({ userId: 'u1', code: codeAt(clock.now) });
      // The previous step is still inside the ±1 window but older: replay.
      const older = new Date(T0.getTime() + 30_000);
      await expect(service.verifyCode({ userId: 'u1', code: codeAt(older) })).rejects.toMatchObject(
        {
          code: 'MFA_CODE_INVALID',
        },
      );
    });

    it('409s when not enrolled and rejects non-numeric input', async () => {
      await expect(service.verifyCode({ userId: 'u1', code: '123456' })).rejects.toMatchObject({
        code: 'MFA_NOT_ENROLLED',
      });
      await enroll();
      clock.now = new Date(T0.getTime() + 30_000);
      await expect(service.verifyCode({ userId: 'u1', code: 'abcdef' })).rejects.toMatchObject({
        code: 'MFA_CODE_INVALID',
      });
    });

    it(`locks after ${String(MAX_FAILURES)} failures, even for a correct code`, async () => {
      await enroll();
      clock.now = new Date(T0.getTime() + 30_000);
      for (let i = 0; i < MAX_FAILURES; i++) {
        await expect(service.verifyCode({ userId: 'u1', code: '000000' })).rejects.toBeInstanceOf(
          AuthError,
        );
      }
      await expect(
        service.verifyCode({ userId: 'u1', code: codeAt(clock.now) }),
      ).rejects.toBeInstanceOf(RateLimitError);
      // The window expires after 15 minutes.
      clock.now = new Date(T0.getTime() + 16 * 60_000);
      await expect(
        service.verifyCode({ userId: 'u1', code: codeAt(clock.now) }),
      ).resolves.toBeUndefined();
    });

    it('a success clears the failure count', async () => {
      await enroll();
      clock.now = new Date(T0.getTime() + 30_000);
      for (let i = 0; i < MAX_FAILURES - 1; i++) {
        await service.verifyCode({ userId: 'u1', code: '000000' }).catch(() => undefined);
      }
      await service.verifyCode({ userId: 'u1', code: codeAt(clock.now) });
      clock.now = new Date(T0.getTime() + 60_000);
      await service.verifyCode({ userId: 'u1', code: '000000' }).catch(() => undefined);
      await expect(
        service.verifyCode({ userId: 'u1', code: codeAt(clock.now) }),
      ).resolves.toBeUndefined();
    });
  });

  describe('disable', () => {
    it('requires a valid, unreplayed code and clears every secret column', async () => {
      await enroll();
      await expect(
        service.disable({ userId: 'u1', currentCode: codeAt(T0) }),
      ).rejects.toMatchObject({ code: 'MFA_CODE_INVALID' });
      clock.now = new Date(T0.getTime() + 30_000);
      await service.disable({ userId: 'u1', currentCode: codeAt(clock.now) });
      const row = users.rows.get('u1');
      expect(row?.mfaEnabled).toBe(false);
      expect(row?.mfaSecretEnc).toBeNull();
      expect(row?.mfaLastUsedStep).toBeNull();
    });
  });

  it('404s for a missing or deleted user', async () => {
    users.put(makeTestUser({ id: 'gone', deletedAt: new Date() }));
    await expect(
      service.beginEnrollment({ userId: 'nobody', accountLabel: 'x' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.verifyCode({ userId: 'gone', code: '123456' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
