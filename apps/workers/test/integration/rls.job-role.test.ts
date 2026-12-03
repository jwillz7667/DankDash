/**
 * Worker jobs under the production database role (audit M-2, migration 0035).
 *
 * Production workers connect as `dankdash_owner`: NOSUPERUSER NOBYPASSRLS,
 * owner of every schema object, so FORCEd row-level security binds it, and
 * every session starts in the `system` RLS context (apps/workers/src/main.ts).
 * A superuser skips RLS entirely, so suites that run jobs as one prove
 * nothing about this. Here each job that touches an RLS table or runs DDL is
 * driven through `createJobPool()`, a pool on a role provisioned with
 * `ownerRoleProvisioningStatements` (the runbook's step A1):
 *
 *   - Metrc reconciliation reads `orders` (FORCEd RLS) and writes
 *     `metrc_transactions`. Run without a context it silently matches
 *     nothing, which is exactly the outage a missing `system` default causes.
 *   - Monthly partition rollover and weekly partition lifecycle run DDL
 *     (CREATE ... PARTITION OF, DETACH, DROP) that only the owner may run.
 *     New partitions must also be readable by the app role via the
 *     runbook's default privileges.
 *
 * Payouts, payout reconciliation and location ingest run on the same pool in
 * their own suites. There is no cart-expiry job in apps/workers; cart lines
 * are only written by the API, whose suite runs as the app role.
 */
import { randomBytes } from 'node:crypto';
import {
  assessDatabaseRole,
  createEncryptionService,
  createPool,
  DispensariesRepository,
  ENCRYPTION_CONTEXT,
  MetrcTransactionsRepository,
  OrderItemsRepository,
  OrdersRepository,
  PartitionsRepository,
  readDatabaseRoleFacts,
  seed,
  stableUuid,
  type EncryptionService,
  type Pool,
} from '@dankdash/db';
import { type MetrcClient, type MetrcReceipt } from '@dankdash/metrc';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  runMetrcReconciliationJob,
  type MetrcReconciliationJobDeps,
} from '../../src/jobs/metrc-reconciliation/metrc-reconciliation.job.js';
import { MonthlyPartitionRolloverService } from '../../src/jobs/monthly-partition-rollover/monthly-partition-rollover.service.js';
import {
  formatPartitionName,
  isoWeekStart,
  PartitionLifecycleService,
} from '../../src/jobs/partition-management/partition-management.service.js';
import { appRoleName, createJobPool } from './job-pool.js';

const LOGGER = pino({ level: 'silent' });
const MPLS = stableUuid('dispensary', 'mpls');
const ALICE = stableUuid('user', 'customer-1');
const ADDR_ALICE = stableUuid('address', 'addr-alice-home');
const PACKAGE_TAG = '1A4FF0100000022000000777';
const RECEIPT_ID = 777_001;
const MS_PER_DAY = 86_400_000;

class RlsJobFixtureError extends Error {
  public override readonly name = 'RlsJobFixtureError';
}

function superuserPool(): Pool {
  const url = process.env['TEST_DATABASE_URL'];
  if (url === undefined || url.length === 0) {
    throw new RlsJobFixtureError('TEST_DATABASE_URL is not set');
  }
  return createPool({
    databaseUrl: url,
    logger: LOGGER,
    maxConnections: 4,
    prepare: false,
    slowQueryThresholdMs: 10_000,
  });
}

function receiptFor(tag: string, at: Date, externalReceiptNumber: string | null): MetrcReceipt {
  return {
    id: RECEIPT_ID,
    receiptNumber: String(RECEIPT_ID).padStart(13, '0'),
    externalReceiptNumber,
    salesDateTime: at,
    salesCustomerType: 'Consumer',
    totalPackages: 1,
    totalPrice: '50.00',
    lastModified: at,
    transactions: [
      {
        packageId: 9001,
        packageLabel: tag,
        productName: 'House Flower 3.5g',
        quantity: '1',
        unitOfMeasure: 'Each',
        totalPrice: '50.00',
      },
    ],
  };
}

describe('worker jobs as the production owner role (RLS enforced)', () => {
  let admin: Pool;
  let job: Pool;
  let noContext: Pool;
  let encryption: EncryptionService;
  let licenseNumber: string;

  beforeAll(async () => {
    admin = superuserPool();
    job = createJobPool('system');
    noContext = createJobPool('none');
    encryption = createEncryptionService({ masterKey: randomBytes(32) });
    await seed({ db: admin.db, logger: LOGGER, truncate: true });
    const [row] = await admin.sql<{ license_number: string }[]>`
      SELECT license_number FROM dispensaries WHERE id = ${MPLS}
    `;
    if (row === undefined) throw new RlsJobFixtureError('seeded MPLS dispensary missing');
    licenseNumber = row.license_number;
  }, 120_000);

  afterAll(async () => {
    await noContext.close();
    await job.close();
    await admin.close();
  });

  it('connects as a non-superuser, non-BYPASSRLS owner the boot check accepts', async () => {
    const facts = await readDatabaseRoleFacts(job);
    expect(facts).toMatchObject({ superuser: false, bypassRls: false, ownsTenantTables: true });
    expect(assessDatabaseRole(facts, { production: true, allowTableOwner: true })).toEqual([]);
  });

  describe('Metrc reconciliation', () => {
    let orderId: string;
    let metrcRowId: string;

    beforeEach(async () => {
      await admin.sql`TRUNCATE TABLE metrc_transactions`;
      // Only MPLS holds a credential, so only it is reconciled.
      await admin.sql`UPDATE dispensaries SET metrc_api_key_enc = NULL`;
      const keyEnc = encryption.encryptString(
        'metrc-user-key',
        ENCRYPTION_CONTEXT.DISPENSARY_METRC_API_KEY,
      );
      await admin.sql`UPDATE dispensaries SET metrc_api_key_enc = ${keyEnc} WHERE id = ${MPLS}`;
      const shortCode = `W${randomBytes(3).toString('hex')}`;
      const [order] = await admin.sql<{ id: string }[]>`
        INSERT INTO orders (
          short_code, user_id, dispensary_id, delivery_address_id,
          status, subtotal_cents, cannabis_tax_cents, sales_tax_cents,
          delivery_fee_cents, total_cents,
          compliance_check_payload, delivery_address_snapshot
        )
        VALUES (
          ${shortCode}, ${ALICE}, ${MPLS}, ${ADDR_ALICE},
          'delivered', 5000, 500, 400, 0, 5900, '{}'::jsonb, '{}'::jsonb
        )
        RETURNING id
      `;
      if (order === undefined) throw new RlsJobFixtureError('order insert returned no row');
      orderId = order.id;
      const [metrcRow] = await admin.sql<{ id: string }[]>`
        INSERT INTO metrc_transactions (order_id, package_tags, reported_at, status)
        VALUES (${orderId}, ${[PACKAGE_TAG]}, NOW() - interval '1 hour', 'reported')
        RETURNING id
      `;
      if (metrcRow === undefined) throw new RlsJobFixtureError('metrc insert returned no row');
      metrcRowId = metrcRow.id;
    });

    function depsOn(pool: Pool, externalReceiptNumber: string | null): MetrcReconciliationJobDeps {
      const fakeMetrc = {
        listActiveReceipts: (input: { readonly licenseNumber: string }) =>
          Promise.resolve(
            input.licenseNumber === licenseNumber
              ? [receiptFor(PACKAGE_TAG, new Date(Date.now() - 3_600_000), externalReceiptNumber)]
              : [],
          ),
        listInactiveReceipts: () => Promise.resolve([]),
      };
      return {
        metricTransactions: new MetrcTransactionsRepository(pool.db),
        orders: new OrdersRepository(pool.db),
        orderItems: new OrderItemsRepository(pool.db),
        dispensaries: new DispensariesRepository(pool.db),
        metrc: fakeMetrc as unknown as MetrcClient,
        encryption,
        logger: LOGGER,
      };
    }

    it('reconciles a reported row through the FORCEd orders policy in system context', async () => {
      const summary = await runMetrcReconciliationJob({
        now: new Date(),
        deps: depsOn(job, orderId),
      });

      expect(summary).toMatchObject({ reconciled: 1, unexpectedUpstream: 0, errors: 0 });
      const [row] = await admin.sql<{ status: string; metrc_receipt_id: string | null }[]>`
        SELECT status, metrc_receipt_id FROM metrc_transactions WHERE id = ${metrcRowId}
      `;
      expect(row).toEqual({ status: 'reconciled', metrc_receipt_id: String(RECEIPT_ID) });
    });

    it('matches nothing without a context: the owner is bound by FORCEd RLS', async () => {
      const summary = await runMetrcReconciliationJob({
        now: new Date(),
        deps: depsOn(noContext, null),
      });

      // The order is invisible, so the local row cannot be attributed to its
      // dispensary and the upstream receipt looks unexpected. The receipt
      // carries no ExternalReceiptNumber: one naming the order would be
      // claimed through metrc_transactions (not an RLS table) by the
      // leftover-receipt path, which is not what this case pins.
      expect(summary).toMatchObject({ reconciled: 0, unexpectedUpstream: 1 });
      const [row] = await admin.sql<{ status: string }[]>`
        SELECT status FROM metrc_transactions WHERE id = ${metrcRowId}
      `;
      expect(row?.status).toBe('reported');
    });
  });

  it('monthly rollover recreates a missing partition as the owner, usable by the app role', async () => {
    const [target] = await admin.sql<{ name: string }[]>`
      SELECT 'audit_log_' || to_char(date_trunc('month', NOW()) + interval '2 months', 'YYYY_MM')
        AS name
    `;
    if (target === undefined) throw new RlsJobFixtureError('could not compute partition name');
    await admin.sql.unsafe(`DROP TABLE IF EXISTS "${target.name}"`);

    const service = new MonthlyPartitionRolloverService({
      partitions: new PartitionsRepository(job.db),
      logger: LOGGER,
      clock: () => new Date(),
    });
    await service.runOnce();

    const ownerName = (await readDatabaseRoleFacts(job)).roleName;
    const [created] = await admin.sql<{ owner: string; app_can_write: boolean }[]>`
      SELECT tableowner AS owner,
             has_table_privilege(${appRoleName()}, quote_ident(tablename), 'INSERT') AS app_can_write
      FROM pg_catalog.pg_tables
      WHERE schemaname = 'public' AND tablename = ${target.name}
    `;
    expect(created).toEqual({ owner: ownerName, app_can_write: true });
  });

  it('weekly partition lifecycle creates, detaches and drops partitions as the owner', async () => {
    const now = new Date();
    // A partition well past the 90-day retention, created the way the job
    // creates them in production (as the owner), so the job may drop it.
    const expiredWeek = isoWeekStart(new Date(now.getTime() - 30 * 7 * MS_PER_DAY));
    const expiredName = formatPartitionName('driver_location_history', expiredWeek);
    const partitions = new PartitionsRepository(job.db);
    await partitions.createWeekPartition('driver_location_history', expiredWeek);
    // Look far enough ahead that at least one week is past the bootstrap
    // horizon (26 weeks) and has to be created now.
    const newWeek = isoWeekStart(new Date(now.getTime() + 30 * 7 * MS_PER_DAY));
    const newName = formatPartitionName('driver_location_history', newWeek);
    await admin.sql.unsafe(`DROP TABLE IF EXISTS "${newName}"`);

    const service = new PartitionLifecycleService({
      partitions,
      archiver: {
        archive: () =>
          Promise.resolve({ objectKey: 'test/archive.parquet', rowCount: 0, bytes: 0 }),
      },
      logger: LOGGER,
      clock: () => now,
      creationLookaheadWeeks: 30,
    });
    const summary = await service.runOnce();

    expect(summary.skipped).toEqual([]);
    expect(summary.droppedPartitions).toContain(expiredName);
    expect(summary.createdPartitions).toContain(newName);
    const rows = await admin.sql<{ tablename: string }[]>`
      SELECT tablename FROM pg_catalog.pg_tables
      WHERE schemaname = 'public' AND tablename = ANY(${[expiredName, newName]})
    `;
    expect(rows.map((r) => r.tablename)).toEqual([newName]);
  });
});
