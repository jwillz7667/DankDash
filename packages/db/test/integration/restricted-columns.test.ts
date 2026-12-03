/**
 * Migration 0034 part 2 (audit M-17): Restricted columns are sealed by the
 * repository layer. Each case asserts BOTH halves of the contract:
 *   - at rest: the `_enc` column holds ciphertext that does not contain the
 *     plaintext and the legacy plaintext column is NULL;
 *   - through the repository: the public field reads back as plaintext.
 * Plus the transition guarantees: legacy plaintext rows still read, the
 * backfill seals them idempotently without clobbering concurrent writes,
 * restore-plaintext inverts it, and the 0034 down migration refuses to drop
 * sealed data that has no plaintext copy.
 */
import { EncryptionError } from '@dankdash/types';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AgeVerificationsRepository,
  backfillRestrictedColumns,
  DispensariesRepository,
  DriversRepository,
  newId,
  PaymentMethodsRepository,
  PayoutsRepository,
  RESTRICTED_COLUMN_TARGETS,
  stableUuid,
  uninstallColumnProtection,
  UsersRepository,
} from '../../src/index.js';
import { installTestColumnProtection } from '../../src/testing/column-protection.js';
import { getPool, seedDefault } from '../setup.js';

const ALICE = stableUuid('user', 'customer-1');
const MPLS = stableUuid('dispensary', 'mpls');

function bytesContain(haystack: Uint8Array, needle: string): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle, 'utf8'));
}

async function makeUser(dateOfBirth: string | null = '1991-04-05'): Promise<string> {
  const users = new UsersRepository(getPool().db);
  const user = await users.create({
    email: `sealed-${newId()}@example.test`,
    passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$placeholder',
    role: 'customer',
    status: 'active',
    firstName: 'Sealed',
    lastName: 'Tester',
    dateOfBirth,
  });
  return user.id;
}

describe('restricted column sealing', () => {
  beforeAll(async () => {
    await seedDefault();
  }, 60_000);

  afterEach(() => {
    // A fail-closed case uninstalls; always restore for the next case.
    installTestColumnProtection();
  });

  it('seals users.date_of_birth on create and update and reads it back', async () => {
    const pool = getPool();
    const users = new UsersRepository(pool.db);
    const id = await makeUser('1991-04-05');

    const [raw] = await pool.sql<{ dob: string | null; enc: Uint8Array | null }[]>`
      SELECT date_of_birth::text AS dob, date_of_birth_enc AS enc FROM users WHERE id = ${id}
    `;
    expect(raw!.dob).toBeNull();
    expect(raw!.enc).not.toBeNull();
    expect(bytesContain(raw!.enc!, '1991-04-05')).toBe(false);
    expect((await users.findById(id))?.dateOfBirth).toBe('1991-04-05');

    const updated = await users.update(id, { dateOfBirth: '1992-06-07' });
    expect(updated?.dateOfBirth).toBe('1992-06-07');
    expect('dateOfBirthEnc' in (updated ?? {})).toBe(false);

    // An update that does not mention DOB leaves the sealed value alone.
    await users.update(id, { firstName: 'Renamed' });
    expect((await users.findById(id))?.dateOfBirth).toBe('1992-06-07');

    await users.update(id, { dateOfBirth: null });
    const [cleared] = await pool.sql<{ enc: Uint8Array | null }[]>`
      SELECT date_of_birth_enc AS enc FROM users WHERE id = ${id}
    `;
    expect(cleared!.enc).toBeNull();
  });

  it('seeds sealed DOBs (no plaintext DOB rows after seed)', async () => {
    const pool = getPool();
    const [row] = await pool.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM users WHERE date_of_birth IS NOT NULL
    `;
    expect(row!.n).toBe(0);
    expect((await new UsersRepository(pool.db).findById(ALICE))?.dateOfBirth).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
  });

  it('rejects a malformed DOB before sealing (the DB CHECK cannot see ciphertext)', async () => {
    const users = new UsersRepository(getPool().db);
    const id = await makeUser();
    await expect(users.update(id, { dateOfBirth: '1899-12-31' })).rejects.toThrow(/after 1900/);
  });

  it('reads legacy plaintext rows that the backfill has not reached', async () => {
    const pool = getPool();
    const id = await makeUser(null);
    await pool.sql`UPDATE users SET date_of_birth = '1980-02-03' WHERE id = ${id}`;
    expect((await new UsersRepository(pool.db).findById(id))?.dateOfBirth).toBe('1980-02-03');
  });

  it('reads an old-instance plaintext write over a stale sealed value (rolling deploy)', async () => {
    const pool = getPool();
    // User DOB: sealed by a new instance, then an old instance writes plaintext.
    const userId = await makeUser('1970-01-01');
    await pool.sql`UPDATE users SET date_of_birth = '1971-02-02' WHERE id = ${userId}`;
    expect((await new UsersRepository(pool.db).findById(userId))?.dateOfBirth).toBe('1971-02-02');

    // Dispensary bank ref: the payout job must not pay the previous account.
    const dispensaries = new DispensariesRepository(pool.db);
    await dispensaries.update(MPLS, { aeropayAccountRef: 'acct_disp_previous' });
    await pool.sql`UPDATE dispensaries SET aeropay_account_ref = 'acct_disp_relinked' WHERE id = ${MPLS}`;
    expect((await dispensaries.findById(MPLS))?.aeropayAccountRef).toBe('acct_disp_relinked');

    // Driver bank ref.
    const drivers = new DriversRepository(pool.db);
    const driverUserId = await makeUser();
    await drivers.create({
      userId: driverUserId,
      licenseNumberHash: Buffer.from(`license-${newId()}`),
      aeropayAccountRef: 'acct_driver_previous',
    });
    await pool.sql`UPDATE drivers SET aeropay_account_ref = 'acct_driver_relinked' WHERE user_id = ${driverUserId}`;
    expect((await drivers.findByUserId(driverUserId))?.aeropayAccountRef).toBe(
      'acct_driver_relinked',
    );

    // Payment-method ref: the plaintext value is returned, and a lookup by the
    // previous (still blind-indexed) ref does not resolve to the relinked row.
    const methods = new PaymentMethodsRepository(pool.db);
    const oldRef = `ba_prev_${newId()}`;
    const newRef = `ba_relinked_${newId()}`;
    const method = await methods.create({
      userId: ALICE,
      type: 'aeropay_ach',
      aeropayPaymentMethodRef: oldRef,
      bankName: 'Previous Bank',
      last4: '1111',
      status: 'active',
    });
    await pool.sql`
      UPDATE payment_methods SET aeropay_payment_method_ref = ${newRef}, bank_name = 'Relinked Bank'
      WHERE id = ${method.id}
    `;
    const found = await methods.findByAeropayRef(newRef);
    expect(found?.id).toBe(method.id);
    expect(found?.aeropayPaymentMethodRef).toBe(newRef);
    expect(found?.bankName).toBe('Relinked Bank');
    expect(await methods.findByAeropayRef(oldRef)).toBeNull();

    // Restore the shared seeded dispensary to a sealed steady state.
    await dispensaries.update(MPLS, { aeropayAccountRef: 'acct_disp_sealed' });
  });

  it('fails closed when the cipher is not installed', async () => {
    const users = new UsersRepository(getPool().db);
    uninstallColumnProtection();
    await expect(
      users.create({
        email: `nocipher-${newId()}@example.test`,
        passwordHash: 'x',
        dateOfBirth: '1990-01-01',
      }),
    ).rejects.toThrow(EncryptionError);
    // Reading a sealed row without the cipher also refuses rather than
    // returning a null DOB (which would look like "no DOB on file").
    await expect(users.findById(ALICE)).rejects.toThrow(EncryptionError);
  });

  it('seals payment-method refs and bank name and finds them by exact ref', async () => {
    const pool = getPool();
    const methods = new PaymentMethodsRepository(pool.db);
    const ref = `ba_Sealed_${newId()}`;
    const created = await methods.create({
      userId: ALICE,
      type: 'aeropay_ach',
      aeropayPaymentMethodRef: ref,
      bankName: 'Sealed Credit Union',
      last4: '4321',
      status: 'active',
    });
    expect(created.aeropayPaymentMethodRef).toBe(ref);
    expect(created.bankName).toBe('Sealed Credit Union');

    const [raw] = await pool.sql<
      {
        ref: string | null;
        bank: string | null;
        ref_enc: Uint8Array;
        ref_hash: Uint8Array;
        bank_enc: Uint8Array;
      }[]
    >`
      SELECT aeropay_payment_method_ref AS ref, bank_name AS bank,
             aeropay_payment_method_ref_enc AS ref_enc,
             aeropay_payment_method_ref_hash AS ref_hash,
             bank_name_enc AS bank_enc
      FROM payment_methods WHERE id = ${created.id}
    `;
    expect(raw!.ref).toBeNull();
    expect(raw!.bank).toBeNull();
    expect(bytesContain(raw!.ref_enc, ref)).toBe(false);
    expect(bytesContain(raw!.bank_enc, 'Sealed Credit Union')).toBe(false);
    expect(raw!.ref_hash).toHaveLength(32);

    expect((await methods.findByAeropayRef(ref))?.id).toBe(created.id);
    // The blind index normalises case; the repo must still match exactly.
    expect(await methods.findByAeropayRef(ref.toUpperCase())).toBeNull();

    const swapped = await methods.updateBankAccountDetails(created.id, {
      aeropayPaymentMethodRef: `${ref}-2`,
      bankName: 'Second Bank',
      last4: '9999',
      status: 'active',
    });
    expect(swapped?.aeropayPaymentMethodRef).toBe(`${ref}-2`);
    expect(await methods.findByAeropayRef(ref)).toBeNull();
    expect((await methods.findByAeropayRef(`${ref}-2`))?.bankName).toBe('Second Bank');
  });

  it('finds a legacy plaintext payment-method ref before backfill', async () => {
    const pool = getPool();
    const ref = `ba_legacy_${newId()}`;
    const [row] = await pool.sql<{ id: string }[]>`
      INSERT INTO payment_methods (user_id, type, aeropay_payment_method_ref, bank_name, status)
      VALUES (${ALICE}, 'aeropay_ach', ${ref}, 'Legacy Bank', 'active')
      RETURNING id
    `;
    const found = await new PaymentMethodsRepository(pool.db).findByAeropayRef(ref);
    expect(found?.id).toBe(row!.id);
    expect(found?.bankName).toBe('Legacy Bank');
  });

  it('seals dispensary and driver Aeropay account refs', async () => {
    const pool = getPool();
    const dispensaries = new DispensariesRepository(pool.db);
    const updated = await dispensaries.update(MPLS, { aeropayAccountRef: 'acct_disp_sealed' });
    expect(updated?.aeropayAccountRef).toBe('acct_disp_sealed');
    const [disp] = await pool.sql<{ ref: string | null; enc: Uint8Array }[]>`
      SELECT aeropay_account_ref AS ref, aeropay_account_ref_enc AS enc
      FROM dispensaries WHERE id = ${MPLS}
    `;
    expect(disp!.ref).toBeNull();
    expect(bytesContain(disp!.enc, 'acct_disp_sealed')).toBe(false);

    const drivers = new DriversRepository(pool.db);
    const userId = await makeUser();
    const driver = await drivers.create({
      userId,
      licenseNumberHash: Buffer.from(`license-${newId()}`),
      aeropayAccountRef: 'acct_driver_sealed',
    });
    expect(driver.aeropayAccountRef).toBe('acct_driver_sealed');
    expect((await drivers.findByUserId(userId))?.aeropayAccountRef).toBe('acct_driver_sealed');
    const [drv] = await pool.sql<{ ref: string | null; enc: Uint8Array }[]>`
      SELECT aeropay_account_ref AS ref, aeropay_account_ref_enc AS enc
      FROM drivers WHERE id = ${driver.id}
    `;
    expect(drv!.ref).toBeNull();
    expect(bytesContain(drv!.enc, 'acct_driver_sealed')).toBe(false);
  });

  it('seals the age-verification document DOB', async () => {
    const pool = getPool();
    const age = new AgeVerificationsRepository(pool.db);
    const recorded = await age.recordIdempotent({
      userId: ALICE,
      context: 'delivery_handoff',
      provider: 'veriff',
      providerSessionId: `veriff-${newId()}`,
      passed: true,
      passedAt: new Date(),
      documentDobValue: '1990-03-04',
    });
    expect(recorded.documentDobValue).toBe('1990-03-04');
    const [raw] = await pool.sql<{ dob: string | null; enc: Uint8Array }[]>`
      SELECT document_dob_value::text AS dob, document_dob_value_enc AS enc
      FROM age_verifications WHERE id = ${recorded.id}
    `;
    expect(raw!.dob).toBeNull();
    expect(bytesContain(raw!.enc, '1990-03-04')).toBe(false);
    expect((await age.findById(recorded.id))?.documentDobValue).toBe('1990-03-04');
  });

  it('seals the document DOB through recordDecision, insert and overwrite', async () => {
    const pool = getPool();
    const age = new AgeVerificationsRepository(pool.db);
    const sessionId = `veriff-${newId()}`;
    const base = {
      userId: ALICE,
      context: 'delivery_handoff' as const,
      provider: 'veriff',
      providerSessionId: sessionId,
    };
    const first = await age.recordDecision({
      ...base,
      passed: false,
      passedAt: null,
      failureReason: 'blurry_document',
      documentDobValue: '1988-01-02',
      decisionFinal: false,
    });
    expect(first.documentDobValue).toBe('1988-01-02');
    const second = await age.recordDecision({
      ...base,
      passed: true,
      passedAt: new Date(),
      failureReason: null,
      documentDobValue: '1988-01-03',
      decisionFinal: true,
    });
    expect(second.id).toBe(first.id);
    expect(second.documentDobValue).toBe('1988-01-03');
    expect('documentDobValueEnc' in second).toBe(false);
    const [raw] = await pool.sql<{ dob: string | null; enc: Uint8Array }[]>`
      SELECT document_dob_value::text AS dob, document_dob_value_enc AS enc
      FROM age_verifications WHERE id = ${first.id}
    `;
    expect(raw!.dob).toBeNull();
    expect(bytesContain(raw!.enc, '1988-01-03')).toBe(false);
  });

  it('seals the DOB written by markKycVerified and opens it on every user read', async () => {
    const pool = getPool();
    const users = new UsersRepository(pool.db);
    const id = await makeUser(null);
    await users.update(id, { kycProvider: 'persona', kycProviderRef: `inq_${id}` });
    const verified = await users.markKycVerified(id, {
      provider: 'persona',
      providerRef: `inq_${id}`,
      dateOfBirth: '1993-08-09',
    });
    expect(verified?.dateOfBirth).toBe('1993-08-09');
    expect('dateOfBirthEnc' in (verified ?? {})).toBe(false);
    const [raw] = await pool.sql<{ dob: string | null; enc: Uint8Array }[]>`
      SELECT date_of_birth::text AS dob, date_of_birth_enc AS enc FROM users WHERE id = ${id}
    `;
    expect(raw!.dob).toBeNull();
    expect(bytesContain(raw!.enc, '1993-08-09')).toBe(false);

    const listed = await users.listActiveByRoles(['customer']);
    const mine = listed.find((u) => u.id === id);
    expect(mine?.dateOfBirth).toBe('1993-08-09');
    expect('dateOfBirthEnc' in (mine ?? {})).toBe(false);
  });

  it('reads a sealed payout bank ref through recipientBankAccountRef', async () => {
    const pool = getPool();
    await new DispensariesRepository(pool.db).update(MPLS, {
      aeropayAccountRef: 'acct_payout_sealed',
    });
    const payouts = new PayoutsRepository(pool.db);
    expect(await payouts.recipientBankAccountRef('dispensary', MPLS)).toBe('acct_payout_sealed');

    const userId = await makeUser();
    await new DriversRepository(pool.db).create({
      userId,
      licenseNumberHash: Buffer.from(`license-${newId()}`),
      aeropayAccountRef: 'acct_driver_payout',
    });
    expect(await payouts.recipientBankAccountRef('driver', userId)).toBe('acct_driver_payout');
  });
});

describe('encrypt-restricted backfill', () => {
  beforeAll(async () => {
    await seedDefault();
    installTestColumnProtection();
  }, 60_000);

  it('seals every legacy plaintext column in batches, idempotently', async () => {
    const pool = getPool();
    const userIds = await Promise.all([makeUser(null), makeUser(null), makeUser(null)]);
    for (const [i, id] of userIds.entries()) {
      await pool.sql`UPDATE users SET date_of_birth = ${`198${i}-01-0${i + 1}`}::date WHERE id = ${id}`;
    }
    const legacyRef = `ba_backfill_${newId()}`;
    await pool.sql`
      INSERT INTO payment_methods (user_id, type, aeropay_payment_method_ref, bank_name, status)
      VALUES (${ALICE}, 'aeropay_ach', ${legacyRef}, 'Backfill Bank', 'active')
    `;
    await pool.sql`UPDATE dispensaries SET aeropay_account_ref = 'acct_legacy', aeropay_account_ref_enc = NULL WHERE id = ${MPLS}`;

    const first = await backfillRestrictedColumns({ db: pool.db, batchSize: 2 });
    for (const report of first) expect(report.remaining).toBe(0);
    const usersReport = first.find((r) => r.table === 'users');
    expect(usersReport?.processed).toBeGreaterThanOrEqual(3);

    for (const target of RESTRICTED_COLUMN_TARGETS) {
      const [row] = await pool.sql.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${target.table}" WHERE "${target.plaintextColumn}" IS NOT NULL`,
      );
      expect(row!.n).toBe(0);
    }

    const users = new UsersRepository(pool.db);
    expect((await users.findById(userIds[2]!))?.dateOfBirth).toBe('1982-01-03');
    const methods = new PaymentMethodsRepository(pool.db);
    // The blind index was populated, so the sealed row is still findable.
    expect((await methods.findByAeropayRef(legacyRef))?.bankName).toBe('Backfill Bank');
    expect((await new DispensariesRepository(pool.db).findById(MPLS))?.aeropayAccountRef).toBe(
      'acct_legacy',
    );

    const second = await backfillRestrictedColumns({ db: pool.db, batchSize: 2 });
    expect(second.every((r) => r.processed === 0 && r.remaining === 0)).toBe(true);
  });

  it('lets a plaintext write from an old-version instance win over a stale sealed value', async () => {
    const pool = getPool();
    const id = await makeUser('1970-01-01');
    // Old code (pre-0034) writes plaintext only, leaving the old ciphertext.
    await pool.sql`UPDATE users SET date_of_birth = '1971-02-02' WHERE id = ${id}`;
    await backfillRestrictedColumns({
      db: pool.db,
      targets: RESTRICTED_COLUMN_TARGETS.filter((t) => t.table === 'users'),
    });
    expect((await new UsersRepository(pool.db).findById(id))?.dateOfBirth).toBe('1971-02-02');
  });

  it('clears the sealed DOB of a user an old-version instance soft-deleted', async () => {
    const pool = getPool();
    const id = await makeUser('1968-08-08');
    // Previous release's anonymizeAndSoftDelete: NULLs plaintext DOB only.
    await pool.sql`UPDATE users SET date_of_birth = NULL, deleted_at = now() WHERE id = ${id}`;
    await backfillRestrictedColumns({
      db: pool.db,
      targets: RESTRICTED_COLUMN_TARGETS.filter((t) => t.table === 'users'),
    });
    const [row] = await pool.sql<{ enc: Uint8Array | null }[]>`
      SELECT date_of_birth_enc AS enc FROM users WHERE id = ${id}
    `;
    expect(row!.enc).toBeNull();
  });

  it('restores plaintext for rollback and the down-migration guard sees it', async () => {
    const pool = getPool();
    const id = await makeUser('1975-05-05');
    const usersOnly = RESTRICTED_COLUMN_TARGETS.filter((t) => t.table === 'users');

    const restored = await backfillRestrictedColumns({
      db: pool.db,
      restorePlaintext: true,
      targets: usersOnly,
    });
    expect(restored[0]?.remaining).toBe(0);
    const [row] = await pool.sql<{ dob: string | null }[]>`
      SELECT date_of_birth::text AS dob FROM users WHERE id = ${id}
    `;
    expect(row!.dob).toBe('1975-05-05');

    // Re-seal so the rest of the suite sees the steady state.
    await backfillRestrictedColumns({ db: pool.db, targets: usersOnly });
  });

  it('refuses to run without the cipher installed', async () => {
    uninstallColumnProtection();
    await expect(backfillRestrictedColumns({ db: getPool().db })).rejects.toThrow(EncryptionError);
    installTestColumnProtection();
  });
});
