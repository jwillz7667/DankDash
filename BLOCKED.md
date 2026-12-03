# BLOCKED: decisions needed from the owner

Items from the 2026-12-02 red-team audit
(`docs/audits/2026-12-02-red-team-audit.md`) that were deliberately not
finished in the remediation pass, because each needs a product, legal, ops or
merge decision rather than more code. Every entry states what is in place
now and the exact decision that unblocks it. Remove an entry once it is
decided and landed.

---

## auth-platform L-6: residual write-timing oracle

**State:** login now runs exactly one argon2 verify on every path, and
checks deleted/banned/suspended only after it (`auth.service.ts` `login`), so
the hash work no longer separates those cases. The success path still does
database writes (session row, refresh family) that the failure paths do not,
so total response time can still separate "valid credentials" from
"invalid".

**Decision needed:** accept the residual (it reveals only that the password
was right, which the 200 already reveals), or require constant-time
responses by padding every login to a fixed floor (for example 250 ms). If
padding: what floor, and does it apply to `/v1/auth/login` only or also to
MFA verify and password reset?

## order-events M-14: CLAUDE.md order-lifecycle wording

**State:** applied in this pass (commit `docs(repo): bring CLAUDE.md in line
with the code`). CLAUDE.md now says that `AUTH_BY_EVENT` and
`resolveOrderTransition` live in `packages/orders/src/authorization.ts`, that
`apps/workers/src/shared/order-transition.ts` is a second sanctioned entry
point (via `OrdersRepository.applyTransition` plus the
`order_transition_outbox`), and that worker transitions reach
`OrderTransitionedEvent` subscribers through the API's outbox drainer.

**Decision needed:** confirm the wording, since CLAUDE.md is the
project-instruction file and the change relaxes the previous "single
chokepoint" rule to two entry points.

## driver-lifecycle L-3: restoring demoted staff/admin accounts

**State:** new driver applications no longer demote an existing owner, staff
or admin role. Accounts demoted before the fix still have the wrong role.
`docs/runbooks/driver-role-repair.md` documents the repair query.

**Decision needed:** who runs the runbook against production, and when.
Should restored accounts also have their sessions revoked (forcing a fresh
login with the restored role)?

## driver-lifecycle C-4 / H-12 / H-21: merge order and R2_PRIVATE_BUCKET_NAME

**State:** the door ID age/name check (C-4), the return/cancel endpoints
(H-12) and the private bucket for driver documents (H-21) are merged on this
branch. H-21 reads `R2_PRIVATE_BUCKET_NAME` (optional in
`packages/config/src/env.ts`, example value `dankdash-prod-private` in
`.env.production.example`; the API refuses it if it equals the public
bucket). When it is unset, driver document uploads are disabled
(`FeatureDisabledError`), so driver onboarding cannot complete.

**Decision needed:** (1) create the private R2 bucket and set
`R2_PRIVATE_BUCKET_NAME` on the api service before this branch deploys;
(2) should the variable become _required_ in production so a missing value
fails at boot instead of disabling onboarding; (3) confirm the deploy order:
bucket and env var first, then this branch.

## checkout M-4: decline handling and the Idempotency-Key

**State:** the Aeropay charge no longer runs inside the checkout
transaction. The order and an `initiated` payment row commit first; the
charge runs after commit with an upstream idempotency key derived from the
order id, and a decline moves the order to `payment_failed` with stock
restored (`checkout.service.ts` header). Three product choices remain open:

1. **Cart on decline.** Today the cart is deleted when the order is created,
   so a declined charge leaves the customer with an empty cart. Keep the
   cart until the charge settles, or rebuild it from the failed order?
2. **Recreate vs reorder.** If the cart is rebuilt, re-read current
   products and prices (recreate) or copy the failed order's line snapshot
   (reorder)?
3. **Idempotency-Key.** The header is optional today; without it a client
   retry creates a second order (the upstream charge key is per order, so
   it does not coalesce across orders). Make it mandatory for
   `POST /v1/checkout`? checkout-web does not send it today, so it would
   have to start sending one first.

## checkout M-4 residual: a crash leaves a pending payment row

**State:** if the process dies after the order commits but before the
charge outcome is recorded, the payment row stays `initiated` with an
unknown upstream state. A client retry with the same Idempotency-Key resumes
the charge; without one, nothing sweeps it.

**Decision needed:** approve a workers sweeper that, after a timeout,
queries Aeropay by the order's idempotency key and settles or fails the row.
What timeout (proposal: 15 minutes), and on "not found upstream" should the
order move to `payment_failed` automatically or be flagged for an operator?

## checkout M-4 residual: cancel during the charge round trip

**State:** the order is re-read just before the charge, so a cancel that
lands earlier stops the charge. A cancel that lands after that re-read,
while the charge HTTP call is in flight, sees no recorded payment yet, so the
cancel path does not refund it; the charge can then complete against a
canceled order.

**Decision needed:** should every cancel flow refund by order id (look up any
captured or later-captured transaction for the order, including one that
completes after the cancel) rather than by the payment row visible at cancel
time? This changes refund semantics for vendor, customer and admin cancels.

## metrc-workers H-8: 72-hour backfill window

**State:** the nightly anti-join backfills a missing Metrc row for any
delivered order younger than `DEFAULT_BACKFILL_MAX_AGE_HOURS` (72). Older gaps are held
for manual review, not reported automatically.

**Decision needed:** legal/compliance confirmation that 72 hours is an
acceptable late-reporting window under OCM rules, or the window to use
instead. Reporting later than the regulator allows may be worse than
alerting and filing manually.

## metrc-workers: production env values

**Decision needed:** set and confirm, per environment:

- `APNS_DRIVER_BUNDLE_ID`: the driver app's real bundle id. The Xcode
  project uses `Res.DankDasher`; some docs and examples use
  `com.dankdash.driver`. Driver pushes go to the wrong topic with the wrong
  one.
- `APNS_PRODUCTION`: `true` only for App Store / TestFlight builds against
  production APNs.
- `DEPLOYMENT_ENVIRONMENT`: set explicitly to `staging` or `preview` on
  non-production Railway environments. The shared service files pin
  `NODE_ENV=production`, so without it those environments resolve as
  production and the workers refuse to start there unless
  `ENABLE_METRC=true`.

## pricing M-10: tax on the pre-discount subtotal

**State:** `computeOrderTotals` in `packages/pricing/src/totals.ts` computes
the cannabis gross receipts tax and the state and local sales tax on the
subtotal _before_ any promo discount. On a discounted order the customer is
charged, and the platform remits, tax on money that was never received.

**Decision needed:** is tax computed after the discount, under Minn. Stat.
section 295.81 (gross receipts tax) and chapter 297A (sales tax)? Answer
separately for dispensary-funded discounts (a price reduction by the
retailer) and platform-funded discounts (possibly third-party consideration
that stays taxable). Who decides: tax counsel.

## compliance (review F9): cross-order purchase velocity

**State:** the MN limits (56.7 g flower, 8 g concentrate, 800 mg edible THC)
are enforced per order only. Nothing looks at a customer's other orders, so
several back-to-back orders, at one dispensary or across dispensaries, each
pass on their own. Not listed in the 2026-12-02 audit table; raised in the
final review.

**Decision needed:** does Minn. Stat. section 342.27 "per transaction" allow
splitting a purchase across orders, or must the platform cap a customer's
total over a window (per day? per dispensary or platform-wide? counting
only active orders or also delivered ones)? If capped, the limit check moves
into the checkout transaction with a lock on the customer's recent orders.
Who decides: compliance counsel, then product.

## auth-platform L-5: no MFA backup or recovery codes

**State:** TOTP only. Replay protection, the server-generated secret and
password re-auth before enrollment are in place (`mfa.service.ts`). A staff
member who loses the authenticator has no self-service way back in;
manager and owner roles require MFA, so they are locked out of the portal.

**Decision needed:** (1) issue one-time backup codes at enrollment, and how
many (proposal: 10, hashed, shown once); (2) the admin-assisted reset policy
(who may reset another user's MFA, what identity check, audit trail);
(3) whether using a backup code or a reset forces password re-auth and
revokes other sessions. Who decides: product and security owner.

## data-protection L-16: upload size and presigned PUT ownership

**State:** enforced server-side. Every presign request declares the exact
`contentLength` (the browser's `file.size`), and the API signs both
`Content-Type` and that `Content-Length` into the presigned PUT, so storage
refuses any other body size. Limits: vendor images (brand, listing, product)
5 MiB (`MAX_IMAGE_BYTES`), driver documents 10 MiB
(`DRIVER_DOCUMENT_MAX_BYTES`). When a vendor image key is bound to a row the
API also HEADs the object and rejects (and deletes, if fresh) anything over
the limit or of the wrong type. The portal sends `contentLength` on all
three image ticket requests. The Sentry scrubbing and pino redaction depth
halves of L-16 are also fixed; only the COA question below is open.

**Decision needed:** COA uploads have no presign path yet; when one is added,
pick its size limit (proposal: 10 MiB, same as driver documents).

## data-protection M-19: free text left after account deletion

**State:** the deletion path now scrubs addresses, bank refs and the session
IP / user-agent trail (`account-deletion.service.ts`). Free text the user
wrote (review bodies, dispute descriptions and messages) is kept as
written.

**Decision needed (product + legal):** on deletion, delete that text, replace
it with a placeholder, or keep it attributed to an anonymized user? Disputes
may need to be kept for chargeback and regulatory evidence, so the answer
may differ between reviews and disputes, and a retention period is needed
for whatever is kept.

## rls M-2: per-user order isolation at the DB tier

**State:** RLS is now FORCEd and the app connects as a non-owner,
NOBYPASSRLS role. Dispensary-scoped isolation is enforced by policy, and
`cart_items` is scoped per user. Customer reads of `orders` / `order_items`
are scoped only by the app-layer owner filter; a test pins that they get no
DB-tier isolation today.

**Decision needed:** add per-user policies on `orders`, `order_items` and
`payment_transactions` (keyed on `app.current_user_id`), which means every
customer-facing order query must run with the user context set, including
workers and webhook paths that act for a user? Or accept app-layer filtering
as the guard for customer rows and record that in the threat model?
