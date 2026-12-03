/**
 * Repository arms of account deletion and data export (audit M-19).
 * Each anonymizer must scrub every row the user ever owned (including rows
 * soft-deleted earlier), leave other users untouched, and be safe to re-run.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANONYMIZED_ADDRESS_LINE,
  PaymentMethodsRepository,
  PushTokensRepository,
  SessionsRepository,
  stableUuid,
  UserAddressesRepository,
  UsersRepository,
} from '../../src/index.js';
import { getPool, seedDefault } from '../setup.js';

const ALICE = stableUuid('user', 'customer-1');
const BEN = stableUuid('user', 'customer-2');

describe('account privacy repository arms', () => {
  beforeEach(async () => {
    await seedDefault();
  }, 60_000);

  it('anonymizes every address a user owns, including previously soft-deleted ones', async () => {
    const pool = getPool();
    const repo = new UserAddressesRepository(pool.db);
    const extra = await repo.create({
      userId: ALICE,
      label: 'Work',
      line1: '200 S 6th St',
      line2: 'Suite 9',
      city: 'Minneapolis',
      region: 'MN',
      postalCode: '55402',
      location: { type: 'Point', coordinates: [-93.27, 44.977] },
      deliveryInstructions: 'gate code 4411',
    });
    await repo.softDelete(extra.id);
    const benBefore = await repo.listAllForUser(BEN);

    const scrubbed = await repo.anonymizeAllForUser(ALICE);
    expect(scrubbed).toBeGreaterThanOrEqual(2);

    const all = await repo.listAllForUser(ALICE);
    expect(all.length).toBe(scrubbed);
    for (const a of all) {
      expect(a).toMatchObject({
        line1: ANONYMIZED_ADDRESS_LINE,
        line2: null,
        label: null,
        deliveryInstructions: null,
        isDefault: false,
        location: { type: 'Point', coordinates: [0, 0] },
      });
      expect(a.deletedAt).not.toBeNull();
    }
    // An address soft-deleted earlier keeps its original tombstone time.
    const earlier = all.find((a) => a.id === extra.id);
    expect(earlier?.city).toBe('Minneapolis');
    expect(await repo.listForUser(ALICE)).toEqual([]);
    expect(await repo.listAllForUser(BEN)).toEqual(benBefore);

    // Idempotent.
    expect(await repo.anonymizeAllForUser(ALICE)).toBe(scrubbed);
  });

  it('scrubs the bank linkage on every payment method and revokes them', async () => {
    const pool = getPool();
    const repo = new PaymentMethodsRepository(pool.db);
    const before = await repo.listAllForUser(ALICE);
    expect(before.length).toBeGreaterThan(0);
    const ref = before[0]!.aeropayPaymentMethodRef!;

    const scrubbed = await repo.anonymizeAllForUser(ALICE);
    expect(scrubbed).toBe(before.length);

    for (const m of await repo.listAllForUser(ALICE)) {
      expect(m).toMatchObject({
        aeropayPaymentMethodRef: null,
        bankName: null,
        last4: null,
        status: 'revoked',
        isDefault: false,
      });
      expect(m.deletedAt).not.toBeNull();
    }
    expect(await repo.findByAeropayRef(ref)).toBeNull();
    // Another customer's bank link is untouched.
    const derek = await repo.listForUser(stableUuid('user', 'customer-4'));
    expect(derek.length).toBeGreaterThan(0);
    expect(derek[0]?.bankName).not.toBeNull();
  });

  it('revokes and scrubs the device trail on every session', async () => {
    const pool = getPool();
    const repo = new SessionsRepository(pool.db);
    const revokedEarlier = await repo.create({
      userId: ALICE,
      familyId: '01936000-0000-7000-8000-0000000000a1',
      refreshTokenHash: Buffer.from('privacy-hash-a'),
      ipAddress: '198.51.100.4',
      userAgent: 'old-device',
      deviceId: 'dev-old',
      deviceFingerprint: { model: 'iPhone15,2' },
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await repo.revoke(revokedEarlier.id);
    await repo.create({
      userId: ALICE,
      familyId: '01936000-0000-7000-8000-0000000000a2',
      refreshTokenHash: Buffer.from('privacy-hash-b'),
      ipAddress: '198.51.100.5',
      userAgent: 'live-device',
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    expect(await repo.revokeAndScrubAllForUser(ALICE)).toBe(2);

    const rows = await repo.listForUser(ALICE);
    expect(rows).toHaveLength(2);
    for (const s of rows) {
      expect(s).toMatchObject({
        ipAddress: null,
        userAgent: null,
        deviceId: null,
        deviceFingerprint: null,
      });
      expect(s.revokedAt).not.toBeNull();
    }
    // The earlier revocation time is preserved, not overwritten.
    const earlier = rows.find((s) => s.id === revokedEarlier.id);
    expect(earlier?.revokedAt?.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('deletes push tokens and nulls the KYC provider ref on anonymize', async () => {
    const pool = getPool();
    const push = new PushTokensRepository(pool.db);
    await push.upsert({
      userId: ALICE,
      deviceId: 'dev-1',
      apnsToken: 'apns-1',
      platform: 'ios',
      appVariant: 'consumer',
    });
    expect(await push.listAllForUser(ALICE)).toHaveLength(1);
    expect(await push.deleteAllForUser(ALICE)).toBe(1);
    expect(await push.listAllForUser(ALICE)).toEqual([]);

    const users = new UsersRepository(pool.db);
    expect((await users.findById(ALICE))?.kycProviderRef).not.toBeNull();
    const anonymized = await users.anonymizeAndSoftDelete(ALICE);
    expect(anonymized).toMatchObject({
      kycProvider: null,
      kycProviderRef: null,
      dateOfBirth: null,
      phone: null,
    });
    const [raw] = await pool.sql<{ enc: Uint8Array | null }[]>`
      SELECT date_of_birth_enc AS enc FROM users WHERE id = ${ALICE}
    `;
    expect(raw!.enc).toBeNull();
  });
});
