# Remediation contracts (2026-12-02 audit)

The audit fixes are implemented by several work packages in parallel. This file pins every
cross-package contract so the API, portal, checkout-web and iOS sides agree. If a work package
needs to deviate, it must update this file in the same commit and say why.

Finding IDs (C-n, H-n, M-n, L-n, I-n) refer to `docs/audits/2026-12-02-red-team-audit.md`.

## Migration numbers

Each work package owns exactly one migration number. Append your own entry to
`packages/db/src/migrations/meta/_journal.json`; never renumber someone else's.

| Number | Work package       |
| ------ | ------------------ |
| 0027   | compliance-catalog |
| 0028   | catalog-governance |
| 0029   | order-events       |
| 0030   | driver-lifecycle   |
| 0031   | payments           |
| 0032   | metrc-workers      |
| 0033   | auth-platform      |
| 0034   | data-protection    |
| 0035   | rls                |
| 0036   | checkout           |

## Auth and MFA (owner: auth-platform)

Privileged roles = `manager`, `owner`, `admin`, `superadmin` (budtender, customer, driver are not).

- `POST /v1/auth/login` body unchanged (`{ email, password, mfaCode? }`).
  - MFA enrolled and no `mfaCode`: unchanged challenge response.
  - Privileged role **not** enrolled: 200 with the normal `{ user, tokens }` shape plus
    `mfaEnrollmentRequired: true`. The access token carries `amr: ['pwd']`.
  - Otherwise `mfaEnrollmentRequired: false`; tokens carry `amr: ['pwd']` or `['pwd','otp']`.
- Access tokens carry an `amr` claim. A privileged principal whose token lacks `otp` gets
  `403 { code: 'MFA_ENROLLMENT_REQUIRED' }` on every route except:
  `POST /v1/auth/mfa/setup`, `POST /v1/auth/mfa/confirm`, `POST /v1/auth/logout`,
  `POST /v1/auth/refresh`, `GET /v1/me`, `GET /v1/me/dispensaries`.
- `POST /v1/auth/mfa/setup` body `{ currentPassword }` → 200
  `{ otpauthUrl, secretBase32, expiresAt }`. Secret generated server-side, stored encrypted as a
  pending secret for 10 minutes. 409 `MFA_ALREADY_ENROLLED` if enrolled.
- `POST /v1/auth/mfa/confirm` body `{ code }` → 200 `{ user, tokens }`, tokens with
  `amr: ['pwd','otp']`. Refresh preserves the session's `amr`.
- `POST /v1/auth/mfa/disable` body `{ code, currentPassword }` → 204.
- `POST /v1/auth/mfa/verify` stays a stateless authenticated check. **iOS must not use it for
  login**; iOS completes MFA login by re-POSTing `/v1/auth/login` with `mfaCode`.
- `POST /v1/auth/logout` body `{ refreshToken }` → 204 (unchanged). Revokes the session; access
  tokens for that `sid` are rejected from then on.
- `POST /v1/auth/socket-ticket` (authenticated, no body) → 200 `{ ticket, expiresAt }`. JWT, same
  signing key, `aud: 'dankdash.socket'`, TTL 60 s, same `sub`/`role`/`sid`/`amr` claims. The
  realtime service accepts it in `handshake.auth.token` alongside normal access tokens. Portal
  uses tickets; iOS may keep sending access tokens.

## Staff provisioning (owner: auth-platform; portal UI: portal-web)

- `GET /v1/me/dispensaries` returns memberships **including pending invites**, each with
  `{ dispensaryId, dispensaryName, staffRole, acceptedAt: string | null }`.
- `POST /v1/me/dispensaries/:dispensaryId/accept-invite` → 200
  `{ dispensaryId, staffRole, acceptedAt }`. Sets `acceptedAt`; if the caller's global role is
  `customer`, promotes it to the accepted staff role. Never demotes, never touches admin roles.
- Portal login is allowed for any user with at least one staff membership (accepted or pending).
  Users with only pending invites land on an "Accept invitation" screen.
- Vendor authorization uses the per-dispensary `staffRole` from `VendorContext` and requires
  `acceptedAt !== null`. The global role only gates portal entry.
- `POST /v1/admin/dispensaries` accepts optional `ownerEmail`; `POST
/v1/admin/dispensaries/:id/owner` body `{ email }` attaches an accepted owner.

## Checkout handoff tip (owner: checkout; consumers: checkout-web, ios)

- `POST /v1/auth/checkout-handoff` body adds optional `driverTipCents` (integer, same bounds as
  checkout tip). Echoed in the handoff claims.
- `POST /v1/auth/checkout-handoff/exchange` response adds `driverTipCents: number | null`.
  checkout-web pre-selects it.
- A handoff `?handoff=` parameter always replaces any existing `dd_checkout` session cookie.

## Push tokens (owner: metrc-workers server side; ios client side)

- `POST /v1/me/push-tokens` response includes the row `id`. Registering a token deactivates any
  other user's active row with the same `apnsToken`.
- `DELETE /v1/me/push-tokens/:id` deactivates (unchanged). iOS calls it on sign-out before
  `/v1/auth/logout`, then re-registers after every sign-in.

## Driver documents (owner: driver-lifecycle; ios client side)

- `POST /v1/driver/applications/document-uploads` body
  `{ kind: 'license' | 'insurance' | 'registration', contentType: 'image/jpeg' | 'image/png' | 'application/pdf', contentLength }`
  → 200 `{ uploadUrl, key, expiresAt }`. Keys live under `drivers/<userId>/documents/` in the
  **private** bucket (`R2_PRIVATE_BUCKET_NAME`), max 10 MiB, presigned PUT with signed length.
- `POST /v1/driver/applications` document entries take `storageKey` = that `key`. The server
  verifies prefix, existence and size, and persists it.

## Driver order exits (owner: driver-lifecycle; consumers: ios, portal)

- `POST /v1/driver/orders/:id/return` body `{ reason }` fires `DRIVER_RETURNED` from
  `id_scan_failed` (and the other states the machine allows), frees the driver, restocks.
- `POST /v1/vendor/orders/:id/cancel` body `{ reason }` fires `STORE_CANCEL`.
- `POST /v1/driver/orders/:id/id-scan-session` returns `409 ID_SCAN_ATTEMPTS_EXHAUSTED` after 3
  failed attempts per order; the client then offers only "Return to dispensary".

## Order events (owner: order-events)

- Every status change, including worker-originated ones, writes a row to the order transition
  outbox inside the transition transaction. The API emits `OrderTransitionedEvent` immediately
  post-commit and marks the row dispatched; a drain loop emits anything left undispatched.
  Listeners must therefore be idempotent per `(orderId, toStatus, eventId)`.
- `OrderTransitionedEvent` gains `eventId` (the `order_events` row id).

## Payments (owner: payments)

- `PaymentMethodsService.handlePaymentSettled(aeropayPaymentId: string, occurredAt: Date): Promise<void>`
  is public. Payment status writes are forward-only compare-and-set (`initiated → authorized →
settled → partially_refunded → refunded`; `initiated|authorized → failed|canceled`), so a row
  inserted as `settled` can never be settled again. **Checkout must insert a sync-settled payment
  as `authorized`** (with `authorizedAt`), commit, then call `handlePaymentSettled` so the
  settlement ledger (distribution) is written under the payment row lock.
- `PaymentMethodsService.settleAeropayPayment(aeropayPaymentId: string, occurredAt: Date): Promise<void>`
  is a thin public alias of `handlePaymentSettled` (same lock, same forward-only CAS, same
  ledger), matching the name checkout's `PaymentSettlementPort` uses. Payments owns
  `apps/api/src/modules/payments/payment-methods.service.ts`: when merging the checkout work
  package, keep payments' version of that file and drop checkout's own `settleAeropayPayment`
  implementation there; checkout's port and call site need no change.
- `POST /v1/vendor/orders/:id/refund` requires per-dispensary `staffRole` `manager` or `owner`
  (budtenders get `403`). Response shape unchanged. The auto-approve limit applies to the order's
  cumulative pending + completed refunds; pending refunds reserve budget.
- Promo apply / checkout rejections for inactive, not-started, expired, other-dispensary and
  not-applicable codes all return `422 PROMO_NOT_FOUND` "This promo code is not valid" (same as an
  unknown code). `PROMO_MIN_SUBTOTAL`, `PROMO_EXHAUSTED`, `PROMO_ALREADY_USED` are unchanged.
  `free_delivery` promos are rejected at creation (`422`) while the delivery fee is 0; vendor
  percent promos are capped at 85 % and fixed promos at `minSubtotal − platform fee`.
  **Portal work package:** the vendor promo form
  (`apps/portal/src/lib/api/vendor-promotions.ts` and its form) still offers `free_delivery` and
  percent values up to 100. It must drop `free_delivery`, cap percent at 85, and cap a fixed
  amount at `minSubtotal − platform fee`, or those submissions get the 422 above.
- `OrderTransitionedEvent` listeners owned by payments: failed terminal states (`canceled`,
  `rejected`, `payment_failed`, `dispatch_failed`, `returned_to_store`) void or refund the payment;
  `delivered` moves the order's driver earnings to the delivering driver (from the held account,
  or from a driver who was assigned at settlement and later dropped the order). Promo redemptions are released for
  `canceled`, `rejected`, `payment_failed`, `dispatch_failed`. All idempotent; a workers sweeper
  (every 15 min) backstops missed events.
- `payment_transactions.review_required_at` / `review_reason` (0031) flag payments needing ops
  review (`payment_failed_after_accept`, `payment_failed_after_settle`,
  `settlement_amount_mismatch`, `automatic_refund_rejected`), and the API or workers log an
  `ALERT payment.<reason>` line for each.
- Refund provider errors (H-10): only a definitive rejection (`PAYMENT_DECLINED`,
  `PAYMENT_METHOD_INVALID`, `PAYMENT_AMOUNT_MISMATCH`; a 409/422 on a retried idempotency key does
  not count) marks a refund `failed` (`402 PAYMENT_DECLINED`). A timeout or 5xx leaves it
  `pending` (`502 PAYMENT_PROVIDER_UNAVAILABLE`, `details.refundStatus = 'pending'`); the workers
  sweeper retries it under the same `refund:<id>` key. Refunds completed by the sweeper do not emit
  the customer `RefundIssuedEvent` (workers have no in-process emitter). The failed-order
  reversal keeps at most one open automatic refund per order (`refunds.automatic`, 0031) and never
  creates a second one after a definitive rejection.
- Payouts (M-26): `payouts.dispatch_bank_account_ref` (0031) pins the bank account of the first
  dispatch; every retry of `payout:<id>` uses it. A `processing` payout that Aeropay reports as
  unknown (404) past 24 h is marked `failed` with reason `reconciliation_orphan` but keeps its
  ledger allocations (not re-paid) and logs `ALERT payout.reconcile_orphan` for ops.
