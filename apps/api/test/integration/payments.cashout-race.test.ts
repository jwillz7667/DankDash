/**
 * C-2 against a real Postgres: the driver cashout and the nightly payout claim
 * read the same unpaid driver ledger and must never pay the same earnings
 * twice. Drives the real `DriverCashoutService` (stub gateway) and the real
 * `claimUnpaidEntriesForPayout` concurrently, so removing the recipient lock
 * (advisory lock + drivers row FOR UPDATE) from either path makes this fail.
 */
import {
  LedgerEntriesRepository,
  PayoutsRepository,
  claimUnpaidEntriesForPayout,
  stableUuid,
  truncateIncludingAppendOnly,
} from '@dankdash/db';
import { PaymentError } from '@dankdash/types';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DriverCashoutService,
  type AeropayDriverPayoutGateway,
  type DriverCashoutScopedRepos,
} from '../../src/modules/drivers/services/driver-cashout.service.js';
import { getPool, seedFixtures } from './setup.js';

const DRIVER = stableUuid('user', 'driver-1');
const BALANCE = 5_000;
const ROUNDS = 5;

/** Stub gateway: never reaches Aeropay, leaves the payout pending. */
class StubGateway implements AeropayDriverPayoutGateway {
  calls = 0;
  requestPayout(): Promise<string | null> {
    this.calls += 1;
    return Promise.resolve(null);
  }
}

function buildService(): DriverCashoutService {
  const db = getPool().db;
  return new DriverCashoutService(
    db,
    (scopedDb): DriverCashoutScopedRepos => ({
      payouts: new PayoutsRepository(scopedDb),
      ledger: new LedgerEntriesRepository(scopedDb),
    }),
    new StubGateway(),
  );
}

async function resetDriverMoney(): Promise<void> {
  const pool = getPool();
  await truncateIncludingAppendOnly(
    pool.sql,
    'TRUNCATE TABLE payout_ledger_allocations, payouts, ledger_entries RESTART IDENTITY CASCADE',
  );
  await new LedgerEntriesRepository(pool.db).recordTransaction([
    { accountType: 'driver', accountRef: DRIVER, creditCents: BALANCE, description: 'earned' },
    { accountType: 'platform_revenue', debitCents: BALANCE, description: 'offset' },
  ]);
}

/** Net cents of every payout that is (or may become) money sent to the driver. */
async function totalPaidOut(): Promise<number> {
  const [row] = await getPool().sql<{ total: string }[]>`
    SELECT COALESCE(SUM(net_cents), 0)::text AS total FROM payouts
    WHERE recipient_type = 'driver' AND recipient_id = ${DRIVER}
      AND status IN ('pending', 'processing', 'completed')
  `;
  return Number(row?.total ?? '0');
}

describe('driver cashout vs nightly payout (C-2) — real Postgres', () => {
  beforeAll(async () => {
    await seedFixtures();
  }, 120_000);

  beforeEach(async () => {
    await resetDriverMoney();
  });

  it('a cashout racing the nightly claim never pays more than the driver earned', async () => {
    const service = buildService();
    for (let round = 0; round < ROUNDS; round += 1) {
      await resetDriverMoney();
      const [cashout, claim] = await Promise.allSettled([
        service.requestCashout(DRIVER, BALANCE),
        claimUnpaidEntriesForPayout(getPool().db, {
          recipientType: 'driver',
          recipientId: DRIVER,
          now: new Date(),
        }),
      ]);

      if (claim.status === 'rejected') throw claim.reason;
      const cashoutPaid = cashout.status === 'fulfilled' ? cashout.value.amountCents : 0;
      const nightlyPaid = claim.value.kind === 'created' ? claim.value.payout.netCents : 0;
      if (cashout.status === 'rejected') {
        expect(cashout.reason).toBeInstanceOf(PaymentError);
        expect(cashout.reason).toMatchObject({ code: 'PAYMENT_AMOUNT_MISMATCH' });
      }
      // Exactly one of them pays the balance; together they never exceed it.
      expect(cashoutPaid + nightlyPaid).toBe(BALANCE);
      expect(await totalPaidOut()).toBe(BALANCE);
    }
  });

  it('two concurrent cashouts for the whole balance: exactly one succeeds', async () => {
    const service = buildService();
    for (let round = 0; round < ROUNDS; round += 1) {
      await resetDriverMoney();
      const results = await Promise.allSettled([
        service.requestCashout(DRIVER, BALANCE),
        service.requestCashout(DRIVER, BALANCE),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ code: 'PAYMENT_AMOUNT_MISMATCH' });
      expect(await totalPaidOut()).toBe(BALANCE);
      // Nothing is left for the nightly run either.
      const claim = await claimUnpaidEntriesForPayout(getPool().db, {
        recipientType: 'driver',
        recipientId: DRIVER,
        now: new Date(),
      });
      expect(claim).toEqual({ kind: 'nothing', netCents: 0 });
    }
  });
});
