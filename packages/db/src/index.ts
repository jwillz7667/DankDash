export * as schema from './schema/index.js';
export * from './schema/index.js';
// Re-export the `sql` tagged-template helper so application code that needs
// raw SQL fragments (e.g. set_config for RLS GUCs) does not have to take a
// direct dependency on `drizzle-orm`. The shape mirrors what the repos use
// internally, so a single import surface stays consistent.
export { sql } from 'drizzle-orm';
export {
  createPool,
  createPoolFromEnv,
  type CreatePoolFromEnvOptions,
  type CreatePoolOptions,
  type Database,
  type Pool,
  type Schema,
} from './client.js';
export {
  currentRlsScope,
  RLS_CONTEXT_GUC,
  RLS_DISPENSARY_GUC,
  RLS_ENFORCED_TABLES,
  RLS_USER_GUC,
  RlsScopeError,
  rlsScopeStatements,
  runInRlsScope,
  withRlsScope,
  type PoolRlsContext,
  type RlsScope,
} from './rls.js';
export {
  appDefaultPrivilegeStatements,
  appRoleProvisioningStatements,
  assessDatabaseRole,
  DatabaseRoleUnsafeError,
  ownerRoleProvisioningStatements,
  readDatabaseRoleFacts,
  verifyDatabaseRole,
  type DatabaseRoleFacts,
  type VerifyDatabaseRoleOptions,
} from './db-role.js';
export {
  defaultMigrationsDir,
  getMigrationStatus,
  MigrationDownNotDefinedError,
  MigrationDriftError,
  MigrationError,
  MigrationFileMissingError,
  MigrationJournalMismatchError,
  MigrationLockBusyError,
  MigrationOutOfOrderError,
  rollbackLastMigration,
  runMigrations,
  type AppliedMigration,
  type MigrationOptions,
  type MigrationStatusEntry,
  type StatusOptions,
} from './migrate.js';
export * from './repositories/index.js';
export { isUniqueViolationOn } from './pg-errors.js';
export {
  isDefinitivePayoutRejection,
  isDefinitiveProviderRejection,
  payoutUpstreamWindow,
  resolvePayoutTerminalTransition,
  type PayoutTerminalResolution,
  type PayoutTerminalStatus,
} from './domain/payout-settlement.js';
export {
  FAILED_TERMINAL_ORDER_STATUSES,
  PAYMENT_STATUS_PREDECESSORS,
  canAdvancePaymentStatus,
  isFailedTerminalOrderStatus,
  type FailedTerminalOrderStatus,
} from './domain/payment-status.js';
export {
  buildRefundLedgerEntries,
  isOrderDistributed,
  priorRefundedFromLedger,
  type RefundLedgerInput,
  type RefundLedgerLeg,
  type RefundLedgerOrder,
} from './domain/refund-ledger.js';
export {
  AUTOMATIC_REFUND_REJECTED_REVIEW_REASON,
  assignHeldDriverEarnings,
  centralDate,
  claimUnpaidEntriesForPayout,
  finalizeRefund,
  findRefundablePayment,
  retryPendingRefund,
  reverseFailedOrderPayment,
  type FailedOrderReversalOutcome,
  type FinalizeRefundOutcome,
  type PaymentFlowDeps,
  type PaymentReversalGateway,
  type PayoutClaim,
  type RefundRetryOutcome,
} from './services/payment-flows.js';
export {
  STALE_SHIFT_INACTIVITY_MS,
  isDriverShiftStale,
  shiftLastActivityAt,
  type ShiftActivitySnapshot,
} from './domain/driver-shift-staleness.js';
export {
  seed,
  stableUuid,
  truncateSeedTables,
  type SeedOptions,
  type SeedSummary,
} from './seed.js';
export {
  assertSeedAllowed,
  assertSeedNodeEnv,
  SEED_ALLOWED_NODE_ENVS,
  type SeedGuardEnv,
} from './seed-guard.js';
export {
  APPEND_ONLY_TRUNCATE_GUC,
  truncateIncludingAppendOnly,
  truncateIncludingAppendOnlyDb,
} from './append-only.js';
export {
  createEncryptionService,
  createEncryptionServiceFromBase64,
  generateMasterKeyBase64,
  ENCRYPTION_CONTEXT,
  type CreateEncryptionServiceOptions,
  type EncryptionContext,
  type EncryptionService,
} from './encryption.js';
export {
  assertIsoDateForSealing,
  blindIndex,
  columnProtection,
  installColumnProtection,
  isColumnProtectionInstalled,
  openColumn,
  sealColumn,
  uninstallColumnProtection,
  type ColumnProtection,
} from './column-protection.js';
export {
  backfillRestrictedColumns,
  RESTRICTED_COLUMN_TARGETS,
  type BackfillColumnReport,
  type BackfillOptions,
  type RestrictedColumnTarget,
} from './encrypt-restricted.js';
export {
  createDocumentHasher,
  createDocumentHasherFromBase64,
  DOCUMENT_HASH_CONTEXT,
  type CreateDocumentHasherOptions,
  type DocumentHashContext,
  type DocumentHasher,
} from './document-hash.js';
export { isPgUniqueViolation } from './pg-errors.js';
