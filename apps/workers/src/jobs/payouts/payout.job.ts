/**
 * Daily payout job.
 *
 * Scheduled at 03:00 America/Chicago (see payout.scheduler.ts). Pays every
 * dispensary and driver their UNPAID ledger balance, then sweeps payouts left
 * `pending` by an earlier crash.
 *
 * Why "unpaid entries" and not a day window (H-14, M-3, M-26, C-2):
 *   - Settlement ledger entries carry the webhook's event time, and Aeropay
 *     settles T+1..T+3 with retries. A window keyed on that time paid each
 *     (recipient, day) once, so a settlement that arrived after the 03:00 run
 *     for its day was never paid. Now each entry is allocated to the payout
 *     that pays it (`payout_ledger_allocations`), and anything unallocated is
 *     paid by the next run, whatever its date.
 *   - Refund drawdowns (`refund_reserve` debits) and driver tip clawbacks net
 *     against whatever is unpaid. A recipient whose unpaid entries net to <= 0
 *     (a refund-only day) gets no payout; the entries stay unpaid and draw
 *     down the next positive balance (carry-forward).
 *   - A missed run needs no catch-up loop over periods: the next run finds
 *     every entry the missed run would have paid.
 *   - Driver instant cashouts write a ledger debit (see DriverCashoutService),
 *     so the nightly driver payout pays earnings net of cashouts; the two can
 *     no longer pay the same earnings twice. Both take the same recipient
 *     lock.
 *
 * Recipients without a linked bank account are skipped without creating a
 * payout: their entries stay unpaid and are paid by the first run after they
 * link a bank (the old job parked such drivers in `pending` rows nothing ever
 * dispatched).
 *
 * Failure handling (M-26): every recipient is processed in its own try/catch,
 * so one bad row never aborts the run. Dispatch:
 *   - Aeropay 2xx → compare-and-set `pending → processing` with the upstream
 *     ref; `payout.paid` / `payout.failed` webhooks (or the reconciliation
 *     cron) finish it.
 *   - Definitive rejection (402/404/422-class) → `failAndRelease`: the payout
 *     fails and its entries become unpaid again for the next run.
 *   - Indeterminate failure (timeout, 5xx) → the row stays `pending`. The
 *     upstream may have created the payout, so releasing the entries could
 *     pay them twice under a new key.
 * The stale-pending sweep at the end of every run re-dispatches `pending`
 * payouts older than {@link STALE_PENDING_MINUTES} with the SAME
 * `payout:<id>` idempotency key and the same body (derived from the row), so a
 * crash between `createPayout` succeeding and the status write is recovered
 * by Aeropay coalescing the retry onto the original payout. It also
 * dispatches driver cashouts created while the stub gateway was active and
 * recipients that have since linked a bank. The sweep walks every page of the
 * stale list (keyset cursor, capped at {@link MAX_STALE_PAGES}), so rows that
 * stay pending cannot starve the rows behind them (Workers L1).
 *
 * Same body on retry (M-26): before the first Aeropay call the bank account
 * is pinned on the row (`dispatch_bank_account_ref`). Every later dispatch of
 * that payout uses the pinned account, never the recipient's current one, so a
 * re-linked bank cannot turn a retry into a different request under the same
 * key. A payout that already carries a pinned account may have reached
 * Aeropay before, so a 409/422 on it is treated as indeterminate (a possible
 * idempotency conflict), not as a rejection that would fail and re-pay it.
 *
 * The job is a pure async function; the scheduler builds deps once and calls
 * runPayoutJob({ now: new Date(), deps }). Tests use in-memory fakes.
 */
import { type AeropayClient, type AeropayPayout } from '@dankdash/aeropay';
import { type Logger } from '@dankdash/config';
import {
  isDefinitivePayoutRejection,
  payoutUpstreamWindow,
  type DispensariesRepository,
  type DriversRepository,
  type LedgerEntriesRepository,
  type Payout,
  type PayoutClaim,
  type PayoutRecipient,
  type PayoutsRepository,
} from '@dankdash/db';

/** A `pending` payout older than this is considered abandoned and re-dispatched. */
export const STALE_PENDING_MINUTES = 30;
/** Page size and page cap for the stale-pending sweep. */
export const STALE_PENDING_PAGE_SIZE = 200;
export const MAX_STALE_PAGES = 50;

export interface PayoutJobDeps {
  readonly dispensaries: Pick<DispensariesRepository, 'findById'>;
  readonly drivers: Pick<DriversRepository, 'findByUserId'>;
  readonly payouts: Pick<
    PayoutsRepository,
    'listStalePending' | 'transitionStatus' | 'failAndRelease' | 'pinDispatchBankAccount'
  >;
  readonly ledger: Pick<LedgerEntriesRepository, 'listRecipientsWithUnpaidEntries'>;
  /** `claimUnpaidEntriesForPayout` bound to the pool (a transaction per call). */
  readonly claimPayout: (input: {
    readonly recipientType: PayoutRecipient;
    readonly recipientId: string;
    readonly now: Date;
  }) => Promise<PayoutClaim>;
  readonly aeropay: Pick<AeropayClient, 'createPayout'>;
  readonly logger: Logger;
}

export interface PayoutJobInput {
  readonly now: Date;
  readonly deps: PayoutJobDeps;
}

export interface RecipientTally {
  readonly dispatched: number;
  readonly failed: number;
  readonly pendingRetry: number;
  readonly skippedNoBank: number;
  readonly carriedForward: number;
  readonly errors: number;
}

export interface PayoutJobSummary {
  readonly dispensaries: RecipientTally;
  readonly drivers: RecipientTally;
  readonly stalePending: {
    readonly scanned: number;
    readonly dispatched: number;
    readonly failed: number;
    readonly stillPending: number;
    readonly errors: number;
  };
}

type RecipientOutcome =
  | 'dispatched'
  | 'failed'
  | 'pendingRetry'
  | 'skippedNoBank'
  | 'carriedForward';

type DispatchOutcome = 'dispatched' | 'failed' | 'pendingRetry';

interface MutableTally {
  dispatched: number;
  failed: number;
  pendingRetry: number;
  skippedNoBank: number;
  carriedForward: number;
  errors: number;
}

function emptyTally(): MutableTally {
  return {
    dispatched: 0,
    failed: 0,
    pendingRetry: 0,
    skippedNoBank: 0,
    carriedForward: 0,
    errors: 0,
  };
}

export async function runPayoutJob(input: PayoutJobInput): Promise<PayoutJobSummary> {
  const { now, deps } = input;
  const log = deps.logger.child({ job: 'payout' });
  log.info('payout job started');

  const tallies: Record<PayoutRecipient, MutableTally> = {
    dispensary: emptyTally(),
    driver: emptyTally(),
  };
  const recipients = await deps.ledger.listRecipientsWithUnpaidEntries();
  for (const recipient of recipients) {
    const tally = tallies[recipient.recipientType];
    try {
      const outcome = await payRecipient(deps, recipient, now, log);
      tally[outcome] += 1;
    } catch (err) {
      tally.errors += 1;
      log.error(
        {
          recipientType: recipient.recipientType,
          recipientId: recipient.recipientId,
          err: err instanceof Error ? err.message : String(err),
        },
        'payout for recipient failed — continuing with the next recipient',
      );
    }
  }

  const stalePending = await sweepStalePending(deps, now, log);
  const summary: PayoutJobSummary = {
    dispensaries: tallies.dispensary,
    drivers: tallies.driver,
    stalePending,
  };
  log.info({ summary }, 'payout job completed');
  return summary;
}

async function resolveBankAccount(
  deps: PayoutJobDeps,
  recipientType: PayoutRecipient,
  recipientId: string,
): Promise<string | null> {
  if (recipientType === 'dispensary') {
    const dispensary = await deps.dispensaries.findById(recipientId);
    return dispensary?.aeropayAccountRef ?? null;
  }
  const driver = await deps.drivers.findByUserId(recipientId);
  return driver?.aeropayAccountRef ?? null;
}

async function payRecipient(
  deps: PayoutJobDeps,
  recipient: { readonly recipientType: PayoutRecipient; readonly recipientId: string },
  now: Date,
  log: Logger,
): Promise<RecipientOutcome> {
  const bankAccountId = await resolveBankAccount(
    deps,
    recipient.recipientType,
    recipient.recipientId,
  );
  if (bankAccountId === null) {
    log.warn(
      { recipientType: recipient.recipientType, recipientId: recipient.recipientId },
      'payout skipped — no Aeropay bank account on file; earnings stay unpaid until linked',
    );
    return 'skippedNoBank';
  }

  const claim = await deps.claimPayout({ ...recipient, now });
  if (claim.kind === 'nothing') {
    log.info(
      {
        recipientType: recipient.recipientType,
        recipientId: recipient.recipientId,
        netCents: claim.netCents,
      },
      'payout skipped — unpaid balance is not positive; carried forward',
    );
    return 'carriedForward';
  }
  return dispatchPayout(deps, claim.payout, bankAccountId, now, log);
}

async function dispatchPayout(
  deps: PayoutJobDeps,
  payout: Payout,
  bankAccountId: string,
  now: Date,
  log: Logger,
): Promise<DispatchOutcome> {
  const context = {
    payoutId: payout.id,
    recipientType: payout.recipientType,
    recipientId: payout.recipientId,
    netCents: payout.netCents,
  };
  // A pinned account means an earlier attempt may have sent this key.
  const retriedKey = payout.dispatchBankAccountRef !== null;
  const pinned = await deps.payouts.pinDispatchBankAccount(payout.id, bankAccountId);
  if (pinned === null) {
    log.warn(context, 'payout left pending before dispatch — another writer owns it');
    return 'pendingRetry';
  }
  const pinnedBank = pinned.dispatchBankAccountRef ?? bankAccountId;
  let upstream: AeropayPayout;
  try {
    upstream = await deps.aeropay.createPayout({
      bankAccountId: pinnedBank,
      amountCents: payout.netCents,
      recipientRef: `${payout.recipientType}:${payout.recipientId}`,
      ...payoutUpstreamWindow(payout),
      idempotencyKey: `payout:${payout.id}`,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'unknown Aeropay error';
    if (isDefinitivePayoutRejection(err, { retriedKey })) {
      await deps.payouts.failAndRelease(payout.id, ['pending'], reason);
      log.error({ ...context, error: reason }, 'aeropay rejected payout — failed and released');
      return 'failed';
    }
    log.warn(
      { ...context, error: reason, retriedKey },
      'aeropay createPayout indeterminate — left pending for the stale-pending sweep',
    );
    return 'pendingRetry';
  }

  const moved = await deps.payouts.transitionStatus(payout.id, ['pending'], 'processing', {
    aeropayPayoutRef: upstream.id,
    initiatedAt: now,
  });
  if (moved === null) {
    log.warn(
      { ...context, aeropayPayoutRef: upstream.id },
      'payout moved out of pending before the dispatch could record it',
    );
  } else {
    log.info({ ...context, aeropayPayoutRef: upstream.id }, 'aeropay payout dispatched');
  }
  return 'dispatched';
}

async function sweepStalePending(
  deps: PayoutJobDeps,
  now: Date,
  log: Logger,
): Promise<PayoutJobSummary['stalePending']> {
  const cutoff = new Date(now.getTime() - STALE_PENDING_MINUTES * 60_000);
  const tally = { scanned: 0, dispatched: 0, failed: 0, stillPending: 0, errors: 0 };
  let after: Payout | null = null;
  for (let page = 0; page < MAX_STALE_PAGES; page += 1) {
    const rows = await deps.payouts.listStalePending(cutoff, STALE_PENDING_PAGE_SIZE, after);
    for (const payout of rows) {
      tally.scanned += 1;
      try {
        // A pinned account is what the first attempt used; reuse it even if
        // the recipient has since re-linked or unlinked a bank.
        const bankAccountId =
          payout.dispatchBankAccountRef ??
          (await resolveBankAccount(deps, payout.recipientType, payout.recipientId));
        if (bankAccountId === null) {
          tally.stillPending += 1;
          continue;
        }
        const outcome = await dispatchPayout(deps, payout, bankAccountId, now, log);
        if (outcome === 'dispatched') tally.dispatched += 1;
        else if (outcome === 'failed') tally.failed += 1;
        else tally.stillPending += 1;
      } catch (err) {
        tally.errors += 1;
        log.error(
          { payoutId: payout.id, err: err instanceof Error ? err.message : String(err) },
          'stale pending payout re-dispatch failed',
        );
      }
    }
    const last = rows[rows.length - 1];
    if (last === undefined || rows.length < STALE_PENDING_PAGE_SIZE) break;
    after = last;
  }
  return tally;
}
