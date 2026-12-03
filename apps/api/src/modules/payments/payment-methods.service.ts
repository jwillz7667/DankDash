/**
 * Payment-methods service — owns GET/POST(link)/DELETE on /v1/payment-methods
 * plus the Aeropay link-completion webhook side effects.
 *
 * Two responsibilities here, kept on the same service because they share
 * the `PaymentMethodsRepository` and would otherwise need a redundant DI
 * graph:
 *
 *   1. **User-facing CRUD.** List the caller's payment methods, kick off
 *      an Aeropay link session (creating a `pending` row up front so the
 *      iOS list reflects it immediately), and soft-delete a row when the
 *      user removes it.
 *
 *   2. **Webhook application.** Consume the Aeropay-verified
 *      `bank_account.linked` / `bank_account.failed` outcomes and
 *      transition the matching `payment_methods` row's `status` accordingly.
 *      The bank metadata (name + last4) is enriched by a follow-up
 *      `getBankAccount` REST call so we don't trust whatever shape Aeropay
 *      decides to put in the webhook envelope's `raw.data.object`.
 *
 * Authorization contract: every method that takes a `paymentMethodId`
 * pairs it with `userId` from the JWT. Cross-user access surfaces as 404
 * (same response for "does not exist" and "belongs to someone else") so a
 * probing call cannot distinguish the two — same shape the cart module
 * uses for cart-id scoping.
 *
 * Why we don't auto-set-default: the iOS settings flow has an explicit
 * "Make Default" CTA, and silently re-defaulting the first successfully
 * linked card would surprise a user who added a second card just to keep
 * the option around. The repository's `setDefault` is exposed for a future
 * PATCH endpoint; until then there is no implicit default promotion.
 */
import { type AeropayBankAccount, type AeropayWebhookOutcome } from '@dankdash/aeropay';
import {
  buildRefundLedgerEntries,
  canAdvancePaymentStatus,
  isFailedTerminalOrderStatus,
  priorRefundedFromLedger,
  CHECKOUT_OUTCOME_UNKNOWN_CODE,
  type Database,
  type LedgerEntriesRepository,
  type NewLedgerEntry,
  type Order,
  type OrdersRepository,
  type PaymentMethod,
  type PaymentMethodsRepository,
  type PaymentTransaction,
  type PaymentTransactionsRepository,
  type RefundsRepository,
} from '@dankdash/db';
import { OrderError } from '@dankdash/orders';
import { computeSettlementDistribution } from '@dankdash/pricing';
import { ConflictError, NotFoundError, PaymentError, RepositoryError } from '@dankdash/types';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OrderTransitionService } from '../orders/order-transition.service.js';
import {
  DispensaryBankLinkService,
  parseDispensaryCustomerRef,
} from './dispensary-bank-link.service.js';
import { DriverBankLinkService, parseDriverCustomerRef } from './driver-bank-link.service.js';
import { PayoutWebhookService } from './payout-webhook.service.js';
import { AEROPAY_CLIENT, type AeropayClientLike } from './tokens.js';
import type {
  LinkAeropayResponse,
  ListPaymentMethodsResponse,
  PaymentMethodResponse,
} from './dto/index.js';

/**
 * Repositories the settlement path re-binds to the transactional handle
 * so the status flip and the distribution ledger writes commit atomically.
 * Kept narrow on purpose — only the writes that must share the tx are
 * exposed; pre-tx reads still use the singleton repos on the service.
 */
export interface SettlementScopedRepos {
  readonly paymentTransactions: PaymentTransactionsRepository;
  readonly ledgerEntries: LedgerEntriesRepository;
  readonly refunds: RefundsRepository;
}

export type SettlementScopedReposFactory = (db: Database) => SettlementScopedRepos;

@Injectable()
export class PaymentMethodsService {
  private readonly logger = new Logger(PaymentMethodsService.name);

  constructor(
    private readonly repo: PaymentMethodsRepository,
    private readonly paymentTransactions: PaymentTransactionsRepository,
    private readonly orders: OrdersRepository,
    private readonly orderTransitions: OrderTransitionService,
    private readonly db: Database,
    private readonly settlementReposFor: SettlementScopedReposFactory,
    @Inject(AEROPAY_CLIENT) private readonly aeropay: AeropayClientLike,
    private readonly dispensaryBankLink: DispensaryBankLinkService,
    private readonly driverBankLink: DriverBankLinkService,
    private readonly payoutWebhooks: PayoutWebhookService,
  ) {}

  async list(userId: string): Promise<ListPaymentMethodsResponse> {
    const rows = await this.repo.listForUser(userId);
    return { paymentMethods: rows.map(toResponse) };
  }

  /**
   * Kick off an Aeropay hosted link session and persist a `pending`
   * row keyed to the resulting `link_session_id`. The iOS client opens
   * `link.hostedUrl`; Aeropay redirects back to `returnUrl` on completion,
   * and the webhook flow promotes the row to `active` once the bank
   * account is linked upstream.
   *
   * Conflict policy: if the user already has an `aeropay_ach` row in
   * `pending` state, we refuse a second link with 409 rather than
   * minting a parallel link session. Multiple in-flight sessions
   * confuse Aeropay's customer_ref bookkeeping and create stranded
   * rows in our DB that never get cleaned up.
   */
  async linkAeropay(userId: string, returnUrl: string): Promise<LinkAeropayResponse> {
    const existing = await this.repo.listForUser(userId);
    const stalePending = existing.find((m) => m.type === 'aeropay_ach' && m.status === 'pending');
    if (stalePending !== undefined) {
      throw new ConflictError(
        'PAYMENT_METHOD_LINK_IN_PROGRESS',
        'an Aeropay bank link session is already pending for this user',
        { paymentMethodId: stalePending.id },
      );
    }

    const link = await this.aeropay.linkBankAccount({
      customerRef: userId,
      returnUrl,
    });

    // Persist the link session id in `aeropay_payment_method_ref` so the
    // webhook can look the row up when Aeropay reports the bank account
    // attached. The id is replaced with the bank-account id on success.
    const row = await this.repo.create({
      userId,
      type: 'aeropay_ach',
      aeropayPaymentMethodRef: link.id,
      bankName: null,
      last4: null,
      isDefault: false,
      status: 'pending',
    });

    return {
      paymentMethod: toResponse(row),
      link: {
        id: link.id,
        hostedUrl: link.hostedUrl,
        expiresAt: link.expiresAt.toISOString(),
      },
    };
  }

  /**
   * Soft-delete a payment method. Hard delete would orphan any historical
   * `payment_transactions` row that references the method id; the schema
   * uses ON DELETE SET NULL but losing the bank ref makes refund handling
   * harder. The repo flips `deleted_at`, clears `is_default`, and updates
   * `updated_at` — the row stays for FK + audit purposes.
   *
   * No 404 detail leakage: a delete against an id the caller does not own
   * also surfaces as 404, identical to "does not exist".
   */
  async delete(userId: string, paymentMethodId: string): Promise<void> {
    const existing = await this.repo.findById(paymentMethodId);
    if (existing?.userId !== userId || existing.deletedAt !== null) {
      throw new NotFoundError('payment_method', paymentMethodId);
    }
    await this.repo.softDelete(paymentMethodId);
  }

  /**
   * Promote a payment method to the user's default, demoting whatever held
   * the flag before. Backs `PATCH /v1/payment-methods/:id { isDefault: true }`.
   *
   * Ownership is validated here before delegating to the repo: `repo.setDefault`
   * clears the user's current default *first* and only then keys the promotion
   * by id, so handing it an id the caller does not own (or a deleted row) would
   * silently strip the existing default while promoting nothing — leaving the
   * user with no default at all. The findById guard makes that unreachable;
   * cross-user / missing ids surface as 404 (same shape as `delete`).
   *
   * Only an `active` method can be defaulted. A `pending` Aeropay link isn't a
   * usable funding source yet, and `failed`/`revoked` rows are dead — defaulting
   * any of them would point checkout at a method it can't charge. Those surface
   * as 409 `PAYMENT_METHOD_NOT_ACTIVE` rather than silently succeeding.
   *
   * Already-default is an idempotent no-op: we return the row untouched instead
   * of opening a redundant transaction, so a double-tap from the client is free.
   */
  async setDefault(
    userId: string,
    paymentMethodId: string,
  ): Promise<{ paymentMethod: PaymentMethodResponse }> {
    const existing = await this.repo.findById(paymentMethodId);
    if (existing?.userId !== userId || existing.deletedAt !== null) {
      throw new NotFoundError('payment_method', paymentMethodId);
    }
    if (existing.status !== 'active') {
      throw new ConflictError(
        'PAYMENT_METHOD_NOT_ACTIVE',
        'only an active payment method can be set as default',
        { paymentMethodId, status: existing.status },
      );
    }
    if (existing.isDefault) {
      return { paymentMethod: toResponse(existing) };
    }

    await this.repo.setDefault(userId, paymentMethodId);

    const updated = await this.repo.findById(paymentMethodId);
    if (updated === null) {
      throw new PaymentError(
        'PAYMENT_METHOD_INVALID',
        'payment_methods row vanished mid-setDefault',
        { paymentMethodId },
        500,
      );
    }
    return { paymentMethod: toResponse(updated) };
  }

  /**
   * Apply an Aeropay-verified webhook outcome. The webhook controller
   * runs `AeropayWebhookVerifier.verify()` first — by the time we get
   * here the signature, timestamp, and envelope shape are all known
   * good, and we trust the typed outcome.
   *
   * Behavior matrix:
   *   - `bank_account.linked`    → resolve the account and branch on its
   *                                 `customer_ref`: a `dispensary:<id>` ref
   *                                 persists the confirmed bank-account id
   *                                 onto the dispensary (payout linking); a
   *                                 `driver:<userId>` ref persists it onto the
   *                                 driver (payout linking); a bare consumer
   *                                 ref flips the pending payment_methods row
   *                                 to `active`, enriches with bank metadata,
   *                                 and rewrites `aeropay_payment_method_ref`
   *                                 to the upstream bank-account id.
   *   - `bank_account.failed`    → dispensary / driver ref → logged, ref
   *                                 untouched; consumer ref → flip the pending
   *                                 payment_methods row to `failed` so the
   *                                 iOS UI can show a retry CTA.
   *   - `payout.paid`            → move the matching `payouts` row
   *                                 `processing` → `completed` (stamps
   *                                 `completed_at`). Keyed by
   *                                 `aeropay_payout_ref`.
   *   - `payout.failed`          → move the matching `payouts` row
   *                                 `processing` → `failed` with the upstream
   *                                 failure reason.
   *   - `payment.authorized`     → flip the payment_transactions row to
   *                                 `authorized` and stamp authorizedAt.
   *                                 Unlocks vendor-accept on the order.
   *   - `payment.settled`        → flip the payment_transactions row to
   *                                 `settled` and stamp settledAt. Phase
   *                                 6.4 layers the distribution ledger
   *                                 writes onto this hook.
   *   - `payment.failed`         → flip the payment_transactions row to
   *                                 `failed` and stamp failedAt; also
   *                                 transition the parent order to
   *                                 `payment_failed` so the vendor /
   *                                 customer see the failure surface.
   *   - `payment.canceled`       → flip the payment_transactions row to
   *                                 `canceled` and stamp canceledAt. The
   *                                 order stays in `placed` — explicit
   *                                 order cancellation is a separate
   *                                 flow with its own auditing.
   *   - `payment.refunded`       → confirm the distribution ledger has been
   *                                 reversed for the refunded amount. Refunds
   *                                 driven through RefundsService already wrote
   *                                 the reverse legs at approval time, so this
   *                                 is a no-op for them; it only writes
   *                                 compensating legs for an *unreversed*
   *                                 remainder — an externally-originated
   *                                 refund / chargeback that never crossed
   *                                 RefundsService. Idempotent (see
   *                                 `handlePaymentRefunded`).
   *   - `ignored` / unknown      → noop.
   *
   * Idempotency: re-receiving the same event after the row is already in
   * the target state is a no-op. The webhook hardening pass in 6.7
   * introduces a `webhook_events_processed` table that dedupes at the
   * controller layer; this method tolerates dupes regardless.
   *
   * Bank-account row lookup: the `data.object.id` on
   * `bank_account.linked` is the Aeropay bank-account id, NOT the
   * link-session id we persisted. We resolve via `getBankAccount` whose
   * response includes the `customer_ref` (== our userId) — and the
   * in-flight pending row is the one we keyed by the link-session id.
   * Two-step is unavoidable because Aeropay does not echo the
   * originating session in the webhook payload.
   *
   * Payment row lookup: `data.object.id` on `payment.*` is the Aeropay
   * payment id; we persisted that same id as
   * `payment_transactions.provider_ref` at checkout time, so a single
   * `findByProviderRef('aeropay', objectId)` resolves the row.
   *
   * One exception: a checkout charge whose outcome stayed unknown was failed
   * closed while its row still carried the `pending:` placeholder ref. If
   * Aeropay did create that payment, its events match no `provider_ref`;
   * they are matched by the echoed `order_ref` instead, the real id is
   * adopted onto the row, and a payment that moved money is reversed
   * (see {@link reverseOutcomeUnknownCharge}).
   */
  async applyWebhook(outcome: AeropayWebhookOutcome): Promise<void> {
    if (outcome.type === 'bank_account.linked') {
      // Resolve the account once; `customer_ref` tells us whether this is a
      // dispensary payout link (`dispensary:<id>`), a driver payout link
      // (`driver:<userId>`), or a bare consumer link.
      const account = await this.aeropay.getBankAccount(outcome.objectId);
      const dispensaryId = parseDispensaryCustomerRef(account.customerRef);
      if (dispensaryId !== null) {
        await this.dispensaryBankLink.applyBankLinked(dispensaryId, account.id);
        return;
      }
      const driverUserId = parseDriverCustomerRef(account.customerRef);
      if (driverUserId !== null) {
        await this.driverBankLink.applyBankLinked(driverUserId, account.id);
        return;
      }
      await this.handleBankAccountLinked(account);
      return;
    }
    if (outcome.type === 'bank_account.failed') {
      const account = await this.aeropay.getBankAccount(outcome.objectId);
      const dispensaryId = parseDispensaryCustomerRef(account.customerRef);
      if (dispensaryId !== null) {
        this.dispensaryBankLink.applyBankFailed(dispensaryId);
        return;
      }
      const driverUserId = parseDriverCustomerRef(account.customerRef);
      if (driverUserId !== null) {
        this.driverBankLink.applyBankFailed(driverUserId);
        return;
      }
      await this.handleBankAccountFailed(account);
      return;
    }
    if (outcome.type === 'payout.paid') {
      await this.payoutWebhooks.applyPaid(outcome.objectId, outcome.occurredAt);
      return;
    }
    if (outcome.type === 'payout.failed') {
      await this.payoutWebhooks.applyFailed(outcome.objectId, outcome.raw);
      return;
    }
    if (outcome.type === 'payment.authorized') {
      await this.handlePaymentAuthorized(
        outcome.objectId,
        outcome.occurredAt,
        extractOrderRef(outcome.raw),
      );
      return;
    }
    if (outcome.type === 'payment.settled') {
      await this.handlePaymentSettled(
        outcome.objectId,
        outcome.occurredAt,
        extractOrderRef(outcome.raw),
      );
      return;
    }
    if (outcome.type === 'payment.failed') {
      await this.handlePaymentFailed(
        outcome.objectId,
        outcome.occurredAt,
        outcome.raw,
        extractOrderRef(outcome.raw),
      );
      return;
    }
    if (outcome.type === 'payment.canceled') {
      await this.handlePaymentCanceled(
        outcome.objectId,
        outcome.occurredAt,
        extractOrderRef(outcome.raw),
      );
      return;
    }
    if (outcome.type === 'payment.refunded') {
      await this.handlePaymentRefunded(
        outcome.objectId,
        outcome.occurredAt,
        extractOrderRef(outcome.raw),
      );
      return;
    }
    // `ignored` / unknown land here as a noop. Returning silently lets the
    // controller 204 so Aeropay drains its retry queue.
  }

  private async handleBankAccountLinked(account: AeropayBankAccount): Promise<void> {
    const bankAccountId = account.id;
    const pending = await this.findPendingForCustomer(account);
    if (pending === null) {
      // Nothing pending and no existing record — race with a deleted
      // row or a webhook from another environment. Treat as benign;
      // surfacing a 4xx would trigger Aeropay's retry storm for an
      // event we genuinely have nothing to do with.
      return;
    }
    if (pending.status === 'active' && pending.aeropayPaymentMethodRef === bankAccountId) {
      // Replay — already applied.
      return;
    }

    const updated = await this.repo.updateBankAccountDetails(pending.id, {
      aeropayPaymentMethodRef: bankAccountId,
      bankName: account.institutionName,
      last4: extractLast4(account.maskedAccountNumber),
      status: 'active',
    });
    if (updated === null) {
      throw new PaymentError(
        'PAYMENT_METHOD_INVALID',
        'payment_methods row vanished mid-webhook',
        { paymentMethodId: pending.id },
        500,
      );
    }
  }

  private async handleBankAccountFailed(account: AeropayBankAccount): Promise<void> {
    const pending = await this.findPendingForCustomer(account);
    if (pending === null) return;
    if (pending.status === 'failed') return;
    await this.repo.updateStatus(pending.id, 'failed');
  }

  private async findPendingForCustomer(account: AeropayBankAccount): Promise<PaymentMethod | null> {
    // First try the bank-account id directly — covers replays of an
    // already-applied `bank_account.linked` plus the failed→retry path.
    const direct = await this.repo.findByAeropayRef(account.id);
    if (direct !== null && direct.userId === account.customerRef) return direct;

    // Otherwise the row was created with the link-session id and has not
    // been rewritten yet — pick the user's most recent `pending`
    // `aeropay_ach` row. `listForUser` orders by isDefault DESC then
    // createdAt DESC, so the first pending entry is the freshest one.
    const all = await this.repo.listForUser(account.customerRef);
    return all.find((m) => m.type === 'aeropay_ach' && m.status === 'pending') ?? null;
  }

  private async handlePaymentAuthorized(
    aeropayPaymentId: string,
    occurredAt: Date,
    orderRef: string | null,
  ): Promise<void> {
    const tx = await this.findPaymentTransaction(aeropayPaymentId, orderRef);
    if (tx === null) return;
    if (isOutcomeUnknownCheckoutFailure(tx)) {
      await this.reverseOrphanedCharge(tx, aeropayPaymentId);
      return;
    }
    // Forward-only (M-9): only `initiated` may become `authorized`. A replay,
    // or an authorize that arrives after settle/fail/cancel, is dropped, and
    // the repo's compare-and-set drops it again if another writer moved the
    // row between this read and the UPDATE.
    if (!canAdvancePaymentStatus(tx.status, 'authorized')) return;
    await this.paymentTransactions.updateStatus(tx.id, 'authorized', {
      authorizedAt: occurredAt,
    });
  }

  /**
   * Alias of {@link handlePaymentSettled} under the name the checkout work
   * package's `PaymentSettlementPort` uses. One implementation, so the
   * sync-settle path gets the same lock, forward-only compare-and-set and
   * settlement ledger as the webhook. See the payments section of
   * docs/audits/2026-12-02-remediation-contracts.md.
   */
  async settleAeropayPayment(aeropayPaymentId: string, occurredAt: Date): Promise<void> {
    await this.handlePaymentSettled(aeropayPaymentId, occurredAt, null);
  }

  /**
   * Reverses an Aeropay payment that exists for a checkout whose charge was
   * failed closed with an unknown outcome (audit M-4 review). The order is
   * already `payment_failed` and its stock restored, so the money must go
   * back: a payment that has not settled is canceled, a settled one is
   * refunded in full. The row adopts the real Aeropay id and ends
   * `canceled` / `refunded` (it never got a placement or settlement ledger,
   * so there is nothing to reverse in the ledger).
   *
   * Callers: the payment webhooks (matched by `order_ref`) and checkout,
   * when a concurrent attempt saw the charge accepted after another attempt
   * had failed it closed. Idempotent: a row that is not an outcome-unknown
   * failure (already reversed, or a normal payment) is left alone, and the
   * refund carries a per-row idempotency key.
   */
  async reverseOutcomeUnknownCharge(aeropayPaymentId: string, orderId: string): Promise<void> {
    const tx = await this.findPaymentTransaction(aeropayPaymentId, orderId);
    if (tx === null || !isOutcomeUnknownCheckoutFailure(tx)) return;
    await this.reverseOrphanedCharge(tx, aeropayPaymentId);
  }

  private async reverseOrphanedCharge(
    tx: PaymentTransaction,
    aeropayPaymentId: string,
  ): Promise<void> {
    // Ask Aeropay for the authoritative state; the event that brought us
    // here may already be stale (authorized, then settled).
    const live = await this.aeropay.getPayment(aeropayPaymentId);
    if (live.orderRef !== tx.orderId) {
      this.logger.error(
        {
          aeropayPaymentId,
          orderRef: live.orderRef,
          orderId: tx.orderId,
          paymentTransactionId: tx.id,
        },
        'aeropay payment reports a different order_ref than its payment_tx; not reversing, reconcile by hand',
      );
      return;
    }
    const reversal = {
      aeropayPaymentId: live.id,
      aeropayStatus: live.status,
      reversedBecause: CHECKOUT_OUTCOME_UNKNOWN_CODE,
    };
    if (live.status === 'initiated' || live.status === 'authorized') {
      await this.aeropay.cancelPayment(live.id);
      await this.paymentTransactions.closeOutcomeUnknownCheckoutCharge(tx.id, 'canceled', {
        canceledAt: new Date(),
        rawResponse: { ...reversal, reversal: 'canceled' },
      });
    } else if (live.status === 'settled') {
      await this.aeropay.refundPayment({
        paymentId: live.id,
        amountCents: live.amountCents,
        reasonCode: 'checkout_outcome_unknown',
        idempotencyKey: `checkout-reversal:${tx.id}`,
      });
      await this.paymentTransactions.closeOutcomeUnknownCheckoutCharge(tx.id, 'refunded', {
        rawResponse: { ...reversal, reversal: 'refunded' },
      });
    } else {
      // failed / canceled / refunded upstream: no money is held. The row
      // keeps its failed status and now carries the real id.
      return;
    }
    this.logger.warn(
      `reversed aeropay payment ${live.id} (${live.status}, ${String(live.amountCents)}c) for ` +
        `order ${tx.orderId}: its checkout had been failed closed with an unknown outcome`,
    );
  }

  /**
   * Apply an Aeropay `payment.settled`. Public because checkout calls it for a
   * payment that Aeropay reports as settled synchronously, so a sync-settled
   * order gets the same distribution ledger as a webhook-settled one.
   *
   * Runs under the payment row lock: compare-and-set `→ settled`, then write
   * the ledger in the same transaction. Three shapes:
   *
   *   - distribute: the normal case — settlement pair plus the distribution to
   *     dispensary / platform / taxes / driver (see `buildSettlementEntries`).
   *   - clearing only, order failed (H-10): the order already ended canceled /
   *     rejected / failed, so nobody earned anything; only the clearing pair is
   *     written and the failed-order reversal (listener or sweeper) refunds the
   *     customer from clearing.
   *   - clearing only, amount mismatch: the order header no longer matches the
   *     charge. Distributing on stale numbers would misallocate money, but
   *     throwing would fail the webhook forever (H-13). The clearing pair is
   *     written and the payment is flagged for ops review.
   *
   * A dispensary-funded discount larger than the dispensary's share no longer
   * throws: the distribution clamps the share at zero and the platform absorbs
   * the shortfall (see @dankdash/pricing `computeSettlementDistribution`).
   */
  async handlePaymentSettled(
    aeropayPaymentId: string,
    occurredAt: Date,
    orderRef: string | null,
  ): Promise<void> {
    const tx = await this.findPaymentTransaction(aeropayPaymentId, orderRef);
    if (tx === null) return;
    if (isOutcomeUnknownCheckoutFailure(tx)) {
      await this.reverseOrphanedCharge(tx, aeropayPaymentId);
      return;
    }
    // Replays and late settles on a failed / canceled / refunded row are
    // dropped (forward-only rule).
    if (!canAdvancePaymentStatus(tx.status, 'settled')) return;

    // The order is the source of truth for the distribution math. A missing
    // order while a payment_transactions row exists is a data-integrity
    // violation (the FK should have prevented it), so fail loudly.
    const order = await this.orders.findById(tx.orderId);
    if (order === null) {
      throw new RepositoryError(
        `handlePaymentSettled: order ${tx.orderId} missing for payment_transactions ${tx.id}`,
      );
    }

    const outcome = await this.db.transaction(async (txDb) => {
      const scoped = this.settlementReposFor(txDb);
      const locked = await scoped.paymentTransactions.lockById(tx.id);
      if (locked === null) {
        throw new RepositoryError(
          `handlePaymentSettled: payment_transactions ${tx.id} vanished mid-settlement`,
        );
      }
      // Another delivery settled (or failed) it while we waited for the lock.
      if (!canAdvancePaymentStatus(locked.status, 'settled')) return 'raced' as const;
      const updated = await scoped.paymentTransactions.updateStatus(tx.id, 'settled', {
        settledAt: occurredAt,
      });
      if (updated === null) {
        throw new RepositoryError(
          `handlePaymentSettled: payment_transactions ${tx.id} could not advance to settled under lock`,
        );
      }

      const mode: SettlementMode =
        order.totalCents !== locked.amountCents
          ? 'clearing_only_mismatch'
          : isFailedTerminalOrderStatus(order.status)
            ? 'clearing_only_failed_order'
            : 'distribute';
      await scoped.ledgerEntries.recordTransaction(
        buildSettlementEntries(order, locked.amountCents, occurredAt, mode),
      );
      if (mode === 'clearing_only_mismatch') {
        await scoped.paymentTransactions.flagForReview(
          tx.id,
          'settlement_amount_mismatch',
          occurredAt,
        );
      }
      return mode;
    });

    if (outcome === 'clearing_only_mismatch') {
      this.logger.error(
        `ALERT payment.settlement_amount_mismatch: order ${order.id} total ` +
          `(${String(order.totalCents)}) does not match payment_transactions ${tx.id} amount ` +
          `(${String(tx.amountCents)}); settled to clearing only and flagged for review`,
      );
    } else if (outcome === 'clearing_only_failed_order') {
      this.logger.warn(
        `payment ${tx.id} settled for order ${order.id} in failed state '${order.status}': ` +
          `distribution skipped; the failed-order reversal refunds the customer`,
      );
    }
  }

  /**
   * Apply an Aeropay `payment.failed` (M-9).
   *
   * The payment row moves to `failed` (compare-and-set, forward-only). Then:
   *
   *   - Order still `placed` (the normal authorization failure): fire
   *     PAYMENT_FAILED through the transition chokepoint.
   *   - Order already in a failed terminal state: nothing is owed either way;
   *     the transition is refused and that is fine.
   *   - Order past `placed` and still live or delivered (an ACH return after
   *     the vendor accepted): the order cannot be moved to `payment_failed`
   *     by the machine, and the goods may already be on their way. The payment
   *     row is flagged for ops review and an `ALERT payment.failed_after_accept`
   *     line is logged for the on-call alert rule; ops decide between
   *     canceling the order and collecting.
   *
   * Idempotent by outcome, not by payment status (H-11). The payment write and
   * the order transition are two commits, so a transition that throws after
   * the payment row committed `failed` leaves the order `placed`. The webhook
   * controller then marks the delivery failed and Aeropay redelivers; on that
   * redelivery the row is already `failed`, and instead of dropping the event
   * the handler finishes the order side: PAYMENT_FAILED again while the order
   * is still `placed`, or the review flag when it moved on without one.
   *
   * A failure on a payment that already settled (an ACH return after
   * settlement) cannot be applied to the row: money has moved and unwinds
   * through a refund or chargeback. It is flagged
   * `payment_failed_after_settle` with an ALERT line instead of being dropped.
   *
   * Why vendor accept is NOT gated on `authorized`: checkout records whatever
   * status `createPayment` returns, and `payment.authorized` arrives later by
   * webhook with no delivery bound anywhere in this codebase (no SLA, no
   * poller, and Aeropay retries for up to 72h). Gating VENDOR_ACCEPT on it
   * would park ordinary orders in `placed` until the vendor-accept timeout
   * cancels them. The review flag plus alert above is the defined workflow for
   * the late-failure window instead.
   */
  private async handlePaymentFailed(
    aeropayPaymentId: string,
    occurredAt: Date,
    raw: Readonly<Record<string, unknown>>,
    orderRef: string | null,
  ): Promise<void> {
    const tx = await this.findPaymentTransaction(aeropayPaymentId, orderRef);
    if (tx === null) return;
    const { failureCode, failureReason } = extractFailureDetails(raw);

    if (tx.status === 'failed') {
      await this.finishFailedPaymentOrder(tx, aeropayPaymentId, occurredAt, {
        failureCode: tx.failureCode ?? failureCode,
        failureReason: tx.failureReason ?? failureReason,
      });
      return;
    }
    if (tx.status === 'settled' || tx.status === 'partially_refunded') {
      await this.paymentTransactions.flagForReview(
        tx.id,
        'payment_failed_after_settle',
        occurredAt,
      );
      this.logger.error(
        `ALERT payment.failed_after_settle: payment_tx=${tx.id} for order ${tx.orderId} is ` +
          `'${tx.status}' and Aeropay reported it failed (aeropay_payment=${aeropayPaymentId}, ` +
          `failure_code=${failureCode ?? 'none'}); not applied to the row, flagged for review`,
      );
      return;
    }
    // Post-cancel and post-refund failures are dropped (forward-only rule).
    if (!canAdvancePaymentStatus(tx.status, 'failed')) return;

    const updated = await this.paymentTransactions.updateStatus(tx.id, 'failed', {
      failedAt: occurredAt,
      failureCode,
      failureReason,
    });
    // Lost the compare-and-set to a concurrent settle / cancel: that writer
    // owns the row now.
    if (updated === null) return;

    await this.transitionOrderToPaymentFailed(tx, aeropayPaymentId, occurredAt, {
      failureCode,
      failureReason,
    });
  }

  /**
   * Redelivery of `payment.failed` for a row that is already `failed`: finish
   * whatever order-side work the earlier delivery did not commit.
   */
  private async finishFailedPaymentOrder(
    tx: PaymentTransaction,
    aeropayPaymentId: string,
    occurredAt: Date,
    failure: { readonly failureCode: string | null; readonly failureReason: string | null },
  ): Promise<void> {
    const order = await this.orders.findById(tx.orderId);
    if (order === null || isFailedTerminalOrderStatus(order.status)) return;
    if (order.status === 'placed') {
      await this.transitionOrderToPaymentFailed(tx, aeropayPaymentId, occurredAt, failure);
      return;
    }
    if (tx.reviewRequiredAt === null) {
      await this.handleLatePaymentFailure(tx, aeropayPaymentId, occurredAt, 'redelivered');
    }
  }

  private async transitionOrderToPaymentFailed(
    tx: PaymentTransaction,
    aeropayPaymentId: string,
    occurredAt: Date,
    failure: { readonly failureCode: string | null; readonly failureReason: string | null },
  ): Promise<void> {
    try {
      await this.orderTransitions.transition({
        orderId: tx.orderId,
        event: 'PAYMENT_FAILED',
        actor: { role: 'system' },
        payload: {
          paymentTransactionId: tx.id,
          aeropayPaymentId,
          failureCode: failure.failureCode,
          failureReason: failure.failureReason,
        },
      });
    } catch (err) {
      if (
        err instanceof OrderError &&
        (err.code === 'ORDER_INVALID_TRANSITION' || err.code === 'ORDER_TERMINAL_STATE')
      ) {
        await this.handleLatePaymentFailure(tx, aeropayPaymentId, occurredAt, err.code);
        return;
      }
      throw err;
    }
  }

  private async handleLatePaymentFailure(
    tx: PaymentTransaction,
    aeropayPaymentId: string,
    occurredAt: Date,
    refusal: string,
  ): Promise<void> {
    const order = await this.orders.findById(tx.orderId);
    if (order !== null && isFailedTerminalOrderStatus(order.status)) {
      this.logger.log(
        `payment.failed for order ${tx.orderId} already in failed state '${order.status}'; ` +
          `nothing owed. payment_tx=${tx.id}`,
      );
      return;
    }
    await this.paymentTransactions.flagForReview(tx.id, 'payment_failed_after_accept', occurredAt);
    this.logger.error(
      `ALERT payment.failed_after_accept: order ${tx.orderId} is '${order?.status ?? 'missing'}' ` +
        `(${refusal}); payment marked failed and flagged for review. ` +
        `payment_tx=${tx.id} aeropay_payment=${aeropayPaymentId}`,
    );
  }

  private async handlePaymentCanceled(
    aeropayPaymentId: string,
    occurredAt: Date,
    orderRef: string | null,
  ): Promise<void> {
    const tx = await this.findPaymentTransaction(aeropayPaymentId, orderRef);
    if (tx === null) return;
    // Forward-only: a settled / failed / refunded row is never canceled.
    if (!canAdvancePaymentStatus(tx.status, 'canceled')) return;
    await this.paymentTransactions.updateStatus(tx.id, 'canceled', {
      canceledAt: occurredAt,
    });
    // The order intentionally stays where it is: a payment cancellation is
    // distinct from an order cancellation, which goes through its own
    // transition with the right actor recorded.
  }

  /**
   * Reconcile the ledger when Aeropay confirms a payment was refunded in full.
   *
   * Refunds made through RefundsService have already written their reversal
   * legs; this handler is the safety net for refunds that never crossed it (an
   * Aeropay-console refund or a chargeback), which would otherwise leave the
   * parties credited for money the customer got back.
   *
   * Under the payment row lock it computes the unreversed remainder:
   *   remainder = charge − already returned (customer credits beyond the
   *               settlement credit) − refunds still pending finalization
   * and writes the same proportional reversal legs every refund uses (M-8).
   * Pending refunds are left to finalize themselves, and while any are open
   * the row stays `partially_refunded` so their finalize can still complete.
   *
   * Idempotent: once the row is `refunded`, a replay short-circuits.
   */
  private async handlePaymentRefunded(
    aeropayPaymentId: string,
    occurredAt: Date,
    orderRef: string | null,
  ): Promise<void> {
    const tx = await this.findPaymentTransaction(aeropayPaymentId, orderRef);
    if (tx === null) {
      this.logger.warn(
        `payment.refunded for unknown aeropay payment ${aeropayPaymentId} — ignoring`,
      );
      return;
    }
    if (tx.status === 'refunded') return;
    // A refund on a payment that never settled is nonsensical (an unsettled
    // charge is canceled, not refunded).
    if (tx.status !== 'settled' && tx.status !== 'partially_refunded') {
      this.logger.warn(
        `payment.refunded for payment_tx ${tx.id} in status '${tx.status}' — ignoring`,
      );
      return;
    }

    const order = await this.orders.findById(tx.orderId);
    if (order === null) {
      throw new RepositoryError(
        `handlePaymentRefunded: order ${tx.orderId} missing for payment_transactions ${tx.id}`,
      );
    }

    const reversed = await this.db.transaction(async (txDb) => {
      const scoped = this.settlementReposFor(txDb);
      const locked = await scoped.paymentTransactions.lockById(tx.id);
      if (locked === null) {
        throw new RepositoryError(
          `handlePaymentRefunded: payment_transactions ${tx.id} vanished mid-reversal`,
        );
      }
      if (locked.status !== 'settled' && locked.status !== 'partially_refunded') return 0;
      const orderLedger = await scoped.ledgerEntries.listForOrder(order.id);
      const prior = priorRefundedFromLedger(orderLedger, locked.amountCents);
      const committed = await scoped.refunds.committedCents(order.id);
      const completedLocally = await scoped.refunds.totalRefundedCents(order.id);
      const pendingLocally = Math.max(0, committed - completedLocally);
      const remainder = locked.amountCents - prior - pendingLocally;
      if (remainder > 0) {
        await scoped.ledgerEntries.recordTransaction(
          buildRefundLedgerEntries({
            order,
            orderLedger,
            refundId: null,
            amountCents: remainder,
            priorRefundedCents: prior,
            occurredAt,
            label: 'refund (external reconciliation)',
          }),
        );
      }
      const next = pendingLocally > 0 ? 'partially_refunded' : 'refunded';
      const updated = await scoped.paymentTransactions.updateStatus(tx.id, next);
      if (updated === null) {
        throw new RepositoryError(
          `handlePaymentRefunded: payment_transactions ${tx.id} could not advance to ${next}`,
        );
      }
      return remainder;
    });
    if (reversed > 0) {
      this.logger.warn(
        `payment.refunded reconciled an unreversed ${String(reversed)}¢ on order ` +
          `${order.id} (payment_tx ${tx.id}) — no local refund covered it; treated as an ` +
          `external/chargeback refund and reversed proportionally`,
      );
    }
  }

  /**
   * Resolves the row for an Aeropay payment id. Normally by `provider_ref`.
   * When that misses and the event names an order, falls back to that
   * order's outcome-unknown checkout charge (still on its `pending:` ref),
   * but only after Aeropay confirms the payment really belongs to that order
   * and is for that amount; the real id is then adopted onto the row
   * (first-wins), so later events match it directly.
   */
  private async findPaymentTransaction(
    aeropayPaymentId: string,
    orderRef: string | null,
  ): Promise<PaymentTransaction | null> {
    const direct = await this.paymentTransactions.findByProviderRef('aeropay', aeropayPaymentId);
    if (direct !== null || orderRef === null) return direct;
    const orphan = await this.paymentTransactions.findOutcomeUnknownCheckoutCharge(orderRef);
    if (orphan === null) return null;
    const live = await this.aeropay.getPayment(aeropayPaymentId);
    if (live.orderRef !== orphan.orderId || live.amountCents !== orphan.amountCents) {
      this.logger.error(
        {
          aeropayPaymentId,
          paymentTransactionId: orphan.id,
          orderRef: live.orderRef,
          amountCents: live.amountCents,
        },
        'aeropay payment does not match the outcome-unknown payment_tx; not adopting',
      );
      return null;
    }
    const adopted = await this.paymentTransactions.adoptProviderRef(
      orphan.id,
      orphan.providerRef,
      aeropayPaymentId,
    );
    if (adopted !== null) {
      this.logger.warn(
        `aeropay payment ${aeropayPaymentId} matched outcome-unknown checkout payment_tx ` +
          `${orphan.id} (order ${orphan.orderId}) by order_ref`,
      );
      return adopted;
    }
    // A concurrent delivery adopted it first.
    return this.paymentTransactions.findByProviderRef('aeropay', aeropayPaymentId);
  }
}

/**
 * A checkout charge failed closed because its outcome was unknown. If
 * Aeropay reports that payment as existing, it must be reversed: the order
 * is `payment_failed` and will never be fulfilled.
 */
function isOutcomeUnknownCheckoutFailure(tx: PaymentTransaction): boolean {
  return (
    tx.provider === 'aeropay' &&
    tx.status === 'failed' &&
    tx.failureCode === CHECKOUT_OUTCOME_UNKNOWN_CODE
  );
}

/** `data.object.order_ref` of a verified `payment.*` webhook envelope. */
function extractOrderRef(raw: Readonly<Record<string, unknown>>): string | null {
  const data = raw['data'];
  if (typeof data !== 'object' || data === null) return null;
  const object = (data as Record<string, unknown>)['object'];
  if (typeof object !== 'object' || object === null) return null;
  const orderRef = (object as Record<string, unknown>)['order_ref'];
  return typeof orderRef === 'string' && UUID_PATTERN.test(orderRef) ? orderRef : null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function toResponse(row: PaymentMethod): PaymentMethodResponse {
  return {
    id: row.id,
    type: row.type,
    aeropayPaymentMethodRef: row.aeropayPaymentMethodRef,
    bankName: row.bankName,
    last4: row.last4,
    isDefault: row.isDefault,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function extractLast4(masked: string): string | null {
  // Aeropay returns masked account numbers like "****1234" or "XXXXXX1234".
  // Pull the trailing 4-digit run; if for any reason the format is unknown
  // we record null rather than truncating an unexpected value.
  const match = /(\d{4})$/.exec(masked);
  return match === null ? null : (match[1] ?? null);
}

/**
 * Pull failureCode / failureReason out of the verified webhook envelope.
 * Aeropay nests these under `data.object.failure_code` / `failure_reason`
 * on `payment.failed` events; either may be absent for soft declines
 * where the upstream provider does not return a reason. We narrow with
 * runtime type checks because the verifier exposes the envelope as
 * `Record<string, unknown>` — by design — and we do not want to widen
 * `string | null` to `unknown` in the persisted row.
 */
function extractFailureDetails(raw: Readonly<Record<string, unknown>>): {
  readonly failureCode: string | null;
  readonly failureReason: string | null;
} {
  const data = raw['data'];
  if (data === null || typeof data !== 'object') return { failureCode: null, failureReason: null };
  const object = (data as Record<string, unknown>)['object'];
  if (object === null || typeof object !== 'object') {
    return { failureCode: null, failureReason: null };
  }
  const obj = object as Record<string, unknown>;
  const failureCode = typeof obj['failure_code'] === 'string' ? obj['failure_code'] : null;
  const failureReason = typeof obj['failure_reason'] === 'string' ? obj['failure_reason'] : null;
  return { failureCode, failureReason };
}

type SettlementLedgerEntry = Omit<NewLedgerEntry, 'id'> & { readonly id?: string };

type SettlementMode = 'distribute' | 'clearing_only_failed_order' | 'clearing_only_mismatch';

/**
 * Ledger entries written when an Aeropay payment settles. One balanced
 * double-entry transaction covering:
 *
 *   1. Settlement: Aeropay clearing → customer (clears the placement-time IOU:
 *      `aeropay_clearing` DR matches the placement CR, `customer` CR matches the
 *      placement DR). Always written.
 *   2. Distribution (mode `distribute` only): customer → dispensary +
 *      platform_revenue + cannabis_tax + sales_tax + driver. The split comes from
 *      `computeSettlementDistribution` in @dankdash/pricing — the same function
 *      the refund legs reverse against — so settlement and refunds cannot
 *      disagree. Its credits sum to the order total whichever party funds a
 *      discount, and a dispensary-funded discount that exceeds the dispensary's
 *      share is clamped (the platform absorbs the shortfall) instead of
 *      throwing (H-13).
 *
 * Driver credit: if `driverId` is null at settlement time (a scheduled order
 * settling before dispatch) the driver leg lands on the held driver account
 * (`accountRef: null`). The payments listener moves it to the delivering
 * driver when the order is delivered, and the workers sweeper backstops a
 * missed event (Payments M9).
 *
 * Zero-amount legs are omitted (the `ledger_one_side_only` CHECK); a negative
 * platform leg (platform-funded promo larger than the fee) is a debit.
 */
/** Order states in which the assigned driver has earned the delivery fee and tip. */
const DRIVER_EARNED_ORDER_STATUSES: ReadonlySet<Order['status']> = new Set([
  'delivered',
  'disputed',
]);

function buildSettlementEntries(
  order: Order,
  amountCents: number,
  occurredAt: Date,
  mode: SettlementMode,
): readonly SettlementLedgerEntry[] {
  const settle: SettlementLedgerEntry[] = [
    {
      orderId: order.id,
      accountType: 'aeropay_clearing',
      accountRef: null,
      debitCents: amountCents,
      creditCents: 0,
      description: `Order ${order.shortCode} settlement (clearing)`,
      occurredAt,
    },
    {
      orderId: order.id,
      accountType: 'customer',
      accountRef: order.userId,
      debitCents: 0,
      creditCents: amountCents,
      description: `Order ${order.shortCode} settlement (customer paid)`,
      occurredAt,
    },
  ];
  if (mode !== 'distribute') return settle;

  const dist = computeSettlementDistribution({
    subtotalCents: order.subtotalCents,
    cannabisTaxCents: order.cannabisTaxCents,
    salesTaxCents: order.salesTaxCents,
    deliveryFeeCents: order.deliveryFeeCents,
    driverTipCents: order.driverTipCents,
    discountCents: order.discountCents,
    discountFundedBy: order.discountFundedBy,
  });

  const entries: SettlementLedgerEntry[] = [
    ...settle,
    {
      orderId: order.id,
      accountType: 'customer',
      accountRef: order.userId,
      debitCents: amountCents,
      creditCents: 0,
      description: `Order ${order.shortCode} distribution`,
      occurredAt,
    },
  ];
  const credit = (
    accountType: SettlementLedgerEntry['accountType'],
    accountRef: string | null,
    cents: number,
    description: string,
  ): void => {
    if (cents === 0) return;
    entries.push({
      orderId: order.id,
      accountType,
      accountRef,
      debitCents: cents < 0 ? -cents : 0,
      creditCents: cents > 0 ? cents : 0,
      description: `Order ${order.shortCode} ${description}`,
      occurredAt,
    });
  };
  credit('dispensary', order.dispensaryId, dist.dispensaryShareCents, 'dispensary share');
  credit(
    'platform_revenue',
    null,
    dist.platformRevenueCents,
    dist.platformRevenueCents < 0 ? 'platform-funded promo subsidy' : 'platform fee',
  );
  credit('cannabis_tax', null, dist.cannabisTaxCents, 'cannabis tax');
  credit('sales_tax', null, dist.salesTaxCents, 'sales tax');
  // The driver leg is earned on delivery (C-2). Before that the assigned
  // driver can still drop the order, so the credit is held (accountRef null)
  // and assignHeldDriverEarnings moves it to whoever delivers.
  const driverRef = DRIVER_EARNED_ORDER_STATUSES.has(order.status) ? order.driverId : null;
  credit(
    'driver',
    driverRef,
    dist.driverPayoutCents,
    driverRef === null ? 'driver payout (held until delivery)' : 'driver payout',
  );
  return entries;
}
