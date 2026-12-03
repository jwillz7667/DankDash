/**
 * runPayoutJob — integration test against a real Postgres+PostGIS database.
 *
 * Drives the job with the production repositories and the real
 * `claimUnpaidEntriesForPayout`, so the allocation SQL, the recipient lock and
 * the compare-and-set status writes are exercised end to end. Aeropay is faked
 * at the deps level (only `createPayout`).
 *
 * Coverage (2026-12-02 audit):
 *   - H-14: a settlement that lands after a run (with an old occurred_at) is
 *     paid by the next run instead of falling into an already-paid window.
 *   - M-3: a refund-only balance carries forward and draws down the next
 *     positive balance.
 *   - M-26: a definitive Aeropay rejection releases the entries for the next
 *     run; an indeterminate failure leaves the payout pending and the
 *     stale-pending sweep re-dispatches it with the same idempotency key.
 *   - Idempotency: a re-run pays nothing twice.
 *   - No bank: nothing is created until the bank is linked.
 */
import { randomUUID } from 'node:crypto';
import { type CreatePayoutInput, type AeropayPayout } from '@dankdash/aeropay';
import {
  DispensariesRepository,
  DriversRepository,
  LedgerEntriesRepository,
  PayoutsRepository,
  claimUnpaidEntriesForPayout,
  createPool,
  stableUuid,
  truncateIncludingAppendOnly,
  type Pool,
} from '@dankdash/db';
import { ExternalServiceError, PaymentError } from '@dankdash/types';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runPayoutJob, type PayoutJobDeps } from '../../src/jobs/payouts/payout.job.js';
import { createJobPool } from './job-pool.js';

const LOGGER = pino({ level: 'silent' });

const NOW = new Date('2026-05-18T08:00:00.000Z'); // 03:00 CDT
const YESTERDAY = new Date('2026-05-17T12:00:00.000Z');

class FakeAeropayPayoutsClient {
  public readonly calls: CreatePayoutInput[] = [];
  public failWith: Error | null = null;
  private seq = 1;

  createPayout = (input: CreatePayoutInput): Promise<AeropayPayout> => {
    this.calls.push(input);
    if (this.failWith !== null) {
      const err = this.failWith;
      this.failWith = null;
      return Promise.reject(err);
    }
    return Promise.resolve({
      id: `pyt_test_${String(this.seq++).padStart(6, '0')}`,
      status: 'pending',
      amountCents: input.amountCents,
      bankAccountId: input.bankAccountId,
      recipientRef: input.recipientRef,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      createdAt: new Date(),
    });
  };
}

class TestEnvNotSetError extends Error {
  public override readonly name = 'TestEnvNotSetError';
  constructor() {
    super('TEST_DATABASE_URL is not set. Did the vitest globalSetup run?');
  }
}

let pool: Pool;
let jobPool: Pool;
let deps: PayoutJobDeps;
let aeropay: FakeAeropayPayoutsClient;
let dispensaryId: string;

interface PayoutRow {
  readonly id: string;
  readonly net_cents: number | string;
  readonly status: string;
  readonly aeropay_payout_ref: string | null;
}

async function payoutsFor(recipientId: string): Promise<readonly PayoutRow[]> {
  return pool.sql.unsafe<PayoutRow[]>(
    `SELECT id, net_cents, status, aeropay_payout_ref FROM payouts
     WHERE recipient_id = $1 ORDER BY created_at, id`,
    [recipientId],
  );
}

async function credit(cents: number, occurredAt: Date = YESTERDAY): Promise<void> {
  await insertLedger({
    orderId: null,
    accountType: 'dispensary',
    accountRef: dispensaryId,
    debitCents: 0,
    creditCents: cents,
    occurredAt,
    description: 'dispensary share',
  });
}

async function refundDrawdown(cents: number, occurredAt: Date = YESTERDAY): Promise<void> {
  await insertLedger({
    orderId: null,
    accountType: 'refund_reserve',
    accountRef: dispensaryId,
    debitCents: cents,
    creditCents: 0,
    occurredAt,
    description: 'refund drawdown',
  });
}

describe('runPayoutJob — unpaid-ledger integration', () => {
  beforeAll(() => {
    const url = process.env['TEST_DATABASE_URL'];
    if (url === undefined || url.length === 0) throw new TestEnvNotSetError();
    pool = createPool({
      databaseUrl: url,
      logger: LOGGER,
      maxConnections: 4,
      prepare: false,
      slowQueryThresholdMs: 10_000,
    });
    // The job itself runs as the production worker role (non-superuser
    // schema owner, bound by FORCEd RLS) in the `system` context, exactly as
    // apps/workers/src/main.ts wires it; `pool` (superuser) only builds and
    // inspects fixtures.
    jobPool = createJobPool();
    aeropay = new FakeAeropayPayoutsClient();
    deps = {
      dispensaries: new DispensariesRepository(jobPool.db),
      drivers: new DriversRepository(jobPool.db),
      ledger: new LedgerEntriesRepository(jobPool.db),
      payouts: new PayoutsRepository(jobPool.db),
      claimPayout: (input) => claimUnpaidEntriesForPayout(jobPool.db, input),
      aeropay,
      logger: LOGGER,
    };
  }, 120_000);

  afterAll(async () => {
    await jobPool.close();
    await pool.close();
  });

  beforeEach(async () => {
    await truncateIncludingAppendOnly(
      pool.sql,
      `TRUNCATE TABLE payouts, ledger_entries, dispensaries CASCADE`,
    );
    dispensaryId = await insertDispensary({ withAeropayBank: true });
    aeropay.calls.length = 0;
    aeropay.failWith = null;
  });

  it('nets credits against refund drawdowns, dispatches once, and pays nothing twice', async () => {
    await credit(7_000);
    await credit(3_000);
    await refundDrawdown(2_500);

    const first = await runPayoutJob({ now: NOW, deps });
    const second = await runPayoutJob({ now: NOW, deps });

    expect(first.dispensaries.dispatched).toBe(1);
    expect(second.dispensaries.dispatched).toBe(0);
    expect(aeropay.calls).toHaveLength(1);
    expect(aeropay.calls[0]?.amountCents).toBe(7_500);
    const rows = await payoutsFor(dispensaryId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('processing');
    expect(aeropay.calls[0]?.idempotencyKey).toBe(`payout:${rows[0]?.id ?? ''}`);
    const [alloc] = await pool.sql.unsafe<Array<{ n: string }>>(
      `SELECT COUNT(*)::text AS n FROM payout_ledger_allocations WHERE payout_id = $1`,
      [rows[0]?.id ?? ''],
    );
    expect(alloc?.n).toBe('3');
  });

  it('pays a late settlement for an already-paid day on the next run (H-14)', async () => {
    await credit(5_000);
    await runPayoutJob({ now: NOW, deps });

    // The settlement webhook for yesterday arrives after the 03:00 run.
    await credit(1_234, YESTERDAY);
    await runPayoutJob({ now: new Date(NOW.getTime() + 24 * 3_600_000), deps });

    expect(aeropay.calls.map((c) => c.amountCents)).toEqual([5_000, 1_234]);
  });

  it('carries a refund-only balance forward and draws down the next positive one (M-3)', async () => {
    await credit(10_000);
    await runPayoutJob({ now: NOW, deps });

    await refundDrawdown(3_000);
    const refundOnly = await runPayoutJob({ now: NOW, deps });
    expect(refundOnly.dispensaries.carriedForward).toBe(1);

    await credit(5_000);
    await runPayoutJob({ now: NOW, deps });

    expect(aeropay.calls.map((c) => c.amountCents)).toEqual([10_000, 2_000]);
  });

  it('releases the entries on a definitive rejection so the next run pays them (M-26)', async () => {
    await credit(4_000);
    aeropay.failWith = new PaymentError('PAYMENT_DECLINED', 'account closed', {}, 402);

    const rejected = await runPayoutJob({ now: NOW, deps });
    const retried = await runPayoutJob({ now: NOW, deps });

    expect(rejected.dispensaries.failed).toBe(1);
    expect(retried.dispensaries.dispatched).toBe(1);
    const rows = await payoutsFor(dispensaryId);
    expect(rows.map((r) => r.status)).toEqual(['failed', 'processing']);
    expect(aeropay.calls.map((c) => c.amountCents)).toEqual([4_000, 4_000]);
  });

  it('leaves an indeterminate failure pending and the stale sweep re-sends the SAME key (M-26)', async () => {
    await credit(6_000);
    aeropay.failWith = new ExternalServiceError('aeropay', 'socket hang up');

    const firstRun = new Date();
    const first = await runPayoutJob({ now: firstRun, deps });
    expect(first.dispensaries.pendingRetry).toBe(1);
    // A rerun before the sweep threshold must not create a second payout.
    await runPayoutJob({ now: firstRun, deps });

    const later = new Date(firstRun.getTime() + 2 * 3_600_000);
    const sweep = await runPayoutJob({ now: later, deps });

    expect(sweep.stalePending.dispatched).toBe(1);
    const rows = await payoutsFor(dispensaryId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('processing');
    expect(aeropay.calls).toHaveLength(2);
    expect(aeropay.calls[0]?.idempotencyKey).toBe(aeropay.calls[1]?.idempotencyKey);
    expect(aeropay.calls[0]?.periodStart).toEqual(aeropay.calls[1]?.periodStart);
  });

  it('creates nothing without a bank and pays everything once one is linked', async () => {
    await pool.sql.unsafe(`UPDATE dispensaries SET aeropay_account_ref = NULL WHERE id = $1`, [
      dispensaryId,
    ]);
    await credit(4_200);

    const noBank = await runPayoutJob({ now: NOW, deps });
    expect(noBank.dispensaries.skippedNoBank).toBe(1);
    expect(await payoutsFor(dispensaryId)).toHaveLength(0);

    await pool.sql.unsafe(`UPDATE dispensaries SET aeropay_account_ref = 'ba_late' WHERE id = $1`, [
      dispensaryId,
    ]);
    await runPayoutJob({ now: NOW, deps });

    expect(aeropay.calls).toHaveLength(1);
    expect(aeropay.calls[0]).toMatchObject({ amountCents: 4_200, bankAccountId: 'ba_late' });
  });

  it('serialises concurrent claims for one recipient: exactly one payout pays each entry', async () => {
    await credit(9_999);

    const [a, b] = await Promise.all([
      claimUnpaidEntriesForPayout(pool.db, {
        recipientType: 'dispensary',
        recipientId: dispensaryId,
        now: NOW,
      }),
      claimUnpaidEntriesForPayout(pool.db, {
        recipientType: 'dispensary',
        recipientId: dispensaryId,
        now: NOW,
      }),
    ]);

    expect([a.kind, b.kind].sort()).toEqual(['created', 'nothing']);
    expect(await payoutsFor(dispensaryId)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface LedgerInsert {
  readonly orderId: string | null;
  readonly accountType: string;
  readonly accountRef: string | null;
  readonly debitCents: number;
  readonly creditCents: number;
  readonly occurredAt: Date;
  readonly description: string;
}

async function insertLedger(input: LedgerInsert): Promise<void> {
  // postgres-js .unsafe() with a positional array does not infer Date → timestamptz,
  // so pass an ISO string and let Postgres cast it. Same reason we cast the enum.
  await pool.sql.unsafe(
    `INSERT INTO ledger_entries
       (id, order_id, account_type, account_ref, debit_cents, credit_cents, description, occurred_at)
     VALUES ($1, $2, $3::ledger_account_type, $4, $5, $6, $7, $8::timestamptz)`,
    [
      randomUUID(),
      input.orderId,
      input.accountType,
      input.accountRef,
      input.debitCents,
      input.creditCents,
      input.description,
      input.occurredAt.toISOString(),
    ],
  );
}

/**
 * Insert a minimal-but-valid dispensaries row. PostGIS columns require a
 * geography literal, so we go through `ST_GeomFromGeoJSON` rather than
 * dropping to raw WKT. The MPLS-shaped polygon is large enough that any
 * point inside the metro area would test_contains, but this suite never
 * asks PostGIS to filter, so the geometry only has to be valid.
 */
async function insertDispensary(opts: { readonly withAeropayBank: boolean }): Promise<string> {
  const id = stableUuid('dispensary', `payout-int-${randomUUID()}`);
  const polygon = JSON.stringify({
    type: 'Polygon',
    coordinates: [
      [
        [-93.33, 44.88],
        [-93.33, 45.06],
        [-93.18, 45.06],
        [-93.18, 44.88],
        [-93.33, 44.88],
      ],
    ],
  });
  const point = JSON.stringify({ type: 'Point', coordinates: [-93.273, 44.987] });
  await pool.sql.unsafe(
    `INSERT INTO dispensaries (
       id, legal_name, license_number, license_type,
       license_issued_at, license_expires_at,
       address_line1, city, region, postal_code,
       location, delivery_polygon, hours_json, status, is_accepting_orders,
       aeropay_account_ref
     ) VALUES (
       $1, $2, $3, 'retailer',
       DATE '2025-01-01', DATE '2030-01-01',
       '720 N Washington', 'Minneapolis', 'MN', '55401',
       ST_SetSRID(ST_GeomFromGeoJSON($4), 4326)::geography,
       ST_SetSRID(ST_GeomFromGeoJSON($5), 4326)::geography,
       '{}'::jsonb, 'active', true,
       $6
     )`,
    [
      id,
      `Payout Test Dispensary ${id.slice(0, 8)}`,
      `MN-RTL-PAYOUT-${id.slice(0, 8)}`,
      point,
      polygon,
      opts.withAeropayBank ? 'ba_test_mpls' : null,
    ],
  );
  return id;
}
