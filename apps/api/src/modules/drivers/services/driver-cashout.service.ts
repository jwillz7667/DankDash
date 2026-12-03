/**
 * Driver cashout orchestration — POST /v1/driver/cashout.
 *
 * The driver ledger is the single source of truth for what a driver is owed
 * (C-2). Settlement credits the `driver` account with the delivery fee and
 * tip of every order whose payment SETTLED; refunds claw back the tip share;
 * nightly payouts allocate the entries they pay; and a cashout writes a debit
 * against the account. Available balance is therefore simply the unpaid
 * entries of the driver's account, credits minus debits — the same set the
 * nightly payout job pays — so a cashout and the nightly run can never pay
 * the same earnings twice.
 *
 * Flow:
 *
 *   1. Validate `amountCents > 0`.
 *   2. In one transaction, under the recipient lock (advisory lock + the
 *      driver row `FOR UPDATE`, shared with the nightly payout job):
 *        - sum the driver's unpaid ledger entries;
 *        - reject with 422 PAYMENT_AMOUNT_MISMATCH if the request exceeds it;
 *        - insert a `pending` payout for the amount, pinned to the driver's
 *          bank account on file (`dispatch_bank_account_ref`, M-26) so every
 *          dispatch of this payout, including the sweeper's retry, sends the
 *          same body under the same idempotency key;
 *        - write DR driver / CR aeropay_clearing for the amount, tagged with
 *          the payout id. The debit stays unallocated, so the nightly job
 *          nets it against the earnings it pays.
 *      Two concurrent cashouts serialise on the lock; the second sees the
 *      first's debit.
 *   3. Outside the transaction, call the payout gateway (idempotency key
 *      `payout:<id>`). On success with an upstream ref the row moves to
 *      `processing`; the stub gateway returns null and the row stays
 *      `pending` for the payout sweeper to dispatch. If Aeropay definitively
 *      rejects it (e.g. no bank account linked), the payout is failed and
 *      released — the debit is reversed — so the driver's balance is
 *      restored, and the error is rethrown for the controller. An
 *      indeterminate failure (timeout, 5xx) leaves the payout pending for the
 *      sweeper to retry under the same idempotency key: failing it could pay
 *      the same money twice if the first request did reach Aeropay.
 */
import {
  isDefinitivePayoutRejection,
  payoutUpstreamWindow,
  type Database,
  type LedgerEntriesRepository,
  type PayoutsRepository,
} from '@dankdash/db';
import { PaymentError, ValidationError } from '@dankdash/types';
import { Injectable, Logger } from '@nestjs/common';
import { DateTime } from 'luxon';
import { DriverCashoutResponseSchema, type DriverCashoutResponse } from '../dto/index.js';

export interface DriverCashoutScopedRepos {
  readonly payouts: PayoutsRepository;
  readonly ledger: LedgerEntriesRepository;
}

export type DriverCashoutScopedReposFactory = (db: Database) => DriverCashoutScopedRepos;

/** Business timezone for the payout row's calendar dates. */
const PAYOUT_TIMEZONE = 'America/Chicago';

/**
 * Narrow boundary between the cashout service and the upstream Aeropay
 * client. The default implementation is a stub (logs, returns null); the live
 * one wraps `AeropayClient.createPayout`.
 */
export interface AeropayDriverPayoutGateway {
  /**
   * Push the cashout to Aeropay. Returns the upstream payout ref on success;
   * the stub returns `null` and the persisted row stays `pending` for the
   * payout sweeper. Implementations throw a typed PaymentError on rejection.
   * `periodStart` / `periodEnd` come from the persisted row so a retry of the
   * same payout sends an identical body under the same idempotency key.
   */
  requestPayout(input: {
    readonly payoutId: string;
    readonly driverUserId: string;
    readonly amountCents: number;
    readonly periodStart: Date;
    readonly periodEnd: Date;
    /** The bank account pinned on the payout row; the gateway must use it when set. */
    readonly bankAccountId?: string;
  }): Promise<string | null>;
}

export interface DriverCashoutServiceConfig {
  /** Clock injection for deterministic tests. */
  readonly clock?: () => Date;
}

@Injectable()
export class DriverCashoutService {
  private readonly logger = new Logger(DriverCashoutService.name);
  private readonly clock: () => Date;

  constructor(
    private readonly db: Database,
    private readonly reposFor: DriverCashoutScopedReposFactory,
    private readonly aeropay: AeropayDriverPayoutGateway,
    config: DriverCashoutServiceConfig = {},
  ) {
    this.clock = config.clock ?? ((): Date => new Date());
  }

  async requestCashout(driverUserId: string, amountCents: number): Promise<DriverCashoutResponse> {
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw new ValidationError('amountCents must be a positive integer', { amountCents });
    }
    const now = this.clock();
    const today = DateTime.fromJSDate(now, { zone: PAYOUT_TIMEZONE }).toISODate() ?? '';

    const payout = await this.db.transaction(async (tx) => {
      const scoped = this.reposFor(tx);
      await scoped.payouts.lockRecipient('driver', driverUserId);
      const unpaid = await scoped.ledger.listUnpaidForRecipient('driver', driverUserId);
      const availableCents = unpaid.reduce((sum, e) => sum + e.creditCents - e.debitCents, 0);
      if (amountCents > availableCents) {
        throw new PaymentError(
          'PAYMENT_AMOUNT_MISMATCH',
          'requested cashout exceeds available balance',
          { requestedCents: amountCents, availableCents },
          422,
        );
      }
      const bankAccountRef = await scoped.payouts.recipientBankAccountRef('driver', driverUserId);
      const created = await scoped.payouts.create({
        recipientType: 'driver',
        recipientId: driverUserId,
        periodStart: today,
        periodEnd: today,
        grossCents: amountCents,
        feesCents: 0,
        netCents: amountCents,
        status: 'pending',
        scheduledFor: today,
        dispatchBankAccountRef: bankAccountRef,
      });
      await scoped.ledger.recordTransaction([
        {
          payoutId: created.id,
          accountType: 'driver',
          accountRef: driverUserId,
          debitCents: amountCents,
          creditCents: 0,
          description: `Driver cashout ${created.id}`,
          occurredAt: now,
        },
        {
          payoutId: created.id,
          accountType: 'aeropay_clearing',
          accountRef: null,
          debitCents: 0,
          creditCents: amountCents,
          description: `Driver cashout ${created.id} clearing`,
          occurredAt: now,
        },
      ]);
      return created;
    });

    let aeropayPayoutRef: string | null;
    try {
      aeropayPayoutRef = await this.aeropay.requestPayout({
        payoutId: payout.id,
        driverUserId,
        amountCents,
        ...payoutUpstreamWindow(payout),
        ...(payout.dispatchBankAccountRef === null
          ? {}
          : { bankAccountId: payout.dispatchBankAccountRef }),
      });
    } catch (err) {
      if (!isDefinitivePayoutRejection(err)) {
        // Timeout / 5xx: the payout may exist upstream. Keep the row pending
        // (and the balance debited); the payout sweeper retries it with the
        // same `payout:<id>` key, which Aeropay coalesces.
        this.logger.warn(
          { err, payoutId: payout.id, driverUserId },
          'Aeropay driver payout request indeterminate — left pending for the payout sweeper',
        );
        return DriverCashoutResponseSchema.parse({
          id: payout.id,
          amountCents: payout.netCents,
          status: 'pending',
          requestedAt: payout.createdAt.toISOString(),
          aeropayPayoutRef: null,
        });
      }
      // Aeropay refused (e.g. no bank linked). Fail the payout and reverse its
      // ledger debit so the balance is available again.
      const reason = err instanceof Error ? err.message : 'driver_cashout_request_failed';
      await this.reposFor(this.db).payouts.failAndRelease(payout.id, ['pending'], reason);
      this.logger.error(
        { err, payoutId: payout.id, driverUserId },
        'Aeropay driver payout request rejected — payout failed and balance restored',
      );
      throw err;
    }

    let status: 'pending' | 'processing' = 'pending';
    if (aeropayPayoutRef !== null) {
      const moved = await this.reposFor(this.db).payouts.transitionStatus(
        payout.id,
        ['pending'],
        'processing',
        { aeropayPayoutRef, initiatedAt: now },
      );
      status = moved === null ? 'pending' : 'processing';
    }

    return DriverCashoutResponseSchema.parse({
      id: payout.id,
      amountCents: payout.netCents,
      status,
      requestedAt: payout.createdAt.toISOString(),
      aeropayPayoutRef,
    });
  }
}
