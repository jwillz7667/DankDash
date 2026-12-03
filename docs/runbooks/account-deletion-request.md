# Account deletion request

Owner: privacy on-call. Background: spec §8.2, audit 2026-12-02 M-19.

## Purpose

A customer, driver or dispensary user asks us to delete their account. The
legal drivers are Minn. Stat. § 325O (right to deletion), Apple App Store
guideline 5.1.1(v) (in-app account deletion) and GDPR Art. 17 for any EU
resident. We erase what we can and keep only what the law requires us to
keep (cannabis sale records, tax/financial records).

Export and deletion are separate requests. If the user wants both, they must
run the export (`data-export-request.md`) **before** deleting: after deletion
the account cannot authenticate and there is nothing left to export except
the retained statutory records.

## What the code does today

There is exactly one deletion path: **`DELETE /v1/me`**, called by the
signed-in user.

- Controller: `apps/api/src/modules/identity/identity.controller.ts`
  (`deleteMe`).
- Orchestration: `apps/api/src/modules/identity/account-deletion.service.ts`
  (`AccountDeletionService.deleteAccount`). Everything below runs in **one
  database transaction**; a failure part-way leaves the account untouched.
- Deletion is **immediate**. There is no cooling-off period, no scheduled
  job, no cancel link, and no `deletion_scheduled` status. (Spec §8.2 asks
  for a 30-day cooling-off period; it is not built. See "Known gaps".)

Order of operations:

1. Refuse with **404** if the account is unknown or already deleted (same
   response for both).
2. Refuse with **409 `ACCOUNT_HAS_ACTIVE_ORDERS`** if any order is not in a
   terminal state. The user must wait for delivery/cancellation and retry.
3. `SessionsRepository.revokeAndScrubAllForUser` — revokes every session
   and nulls IP address, user agent, device id and device fingerprint on
   every session row (revoked ones too).
4. `PasswordResetTokensRepository.invalidateAllActiveForUser`.
5. `UserAddressesRepository.anonymizeAllForUser` — on every address the
   user ever saved: `line1` → `[deleted]`, `line2`/`label`/
   `delivery_instructions` → null, `location` → POINT(0 0), tombstoned.
   City, region and postal code are kept (coarse; the retained orders
   aggregate on them).
6. `PaymentMethodsRepository.anonymizeAllForUser` — on every payment
   method: Aeropay ref (sealed, blind index and legacy plaintext), bank
   name, last4 → null; status → `revoked`; tombstoned.
7. `FavoritesRepository.deleteAllForUser` and
   `PushTokensRepository.deleteAllForUser` — hard-deleted.
8. `UsersRepository.anonymizeAndSoftDelete` — email →
   `deleted+<uuid>@deleted.invalid`; phone, first/last name, DOB (legacy
   and sealed), KYC provider and KYC provider ref, MFA secret → null;
   password hash → a non-verifiable sentinel; `deleted_at` stamped.

### Retained (by law, not deleted)

| Record                                                         | Why                                      | Note                                                                                                                     |
| -------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `orders`, `order_items`                                        | OCM sale records (5 years per spec §8.2) | `delivery_address_snapshot` keeps the delivery address; `customer_review` free text is kept as written (may contain PII) |
| `order_disputes`                                               | refund / chargeback evidence             | `description` and `resolution_note` free text are kept as written (may contain PII)                                      |
| `order_events`, `order_status_history`                         | append-only audit trail                  | cannot be modified (DB triggers)                                                                                         |
| `payment_transactions`, `ledger_entries`, `refunds`, `payouts` | IRS (7 years)                            | reference the anonymized user and payment-method rows                                                                    |
| `age_verifications`, `user_id_documents`                       | age-verification proof                   | document numbers are stored only as HMAC hashes                                                                          |
| `compliance_checks`, `metrc_transactions`                      | regulatory audit                         |                                                                                                                          |
| `notifications`                                                | delivery log                             | not scrubbed today — see "Known gaps"                                                                                    |

Drivers: the `drivers` row (vehicle, insurance key, payout account ref) is
**not** touched by `DELETE /v1/me`. See "Known gaps".

## Procedure

### Step 0 — Triage

Within 1 business day: open a `PRIVACY-DEL` ticket, record the subject type
(customer / driver / vendor user), the inbound channel and the verification
evidence.

### Step 1 — Route to the in-app path

The normal case needs no operator action: the user deletes from
Settings → Account → Delete account (iOS) and gets an in-app confirmation.

For requests by email or letter:

1. Verify the requester controls the account-of-record email (reply-to-
   confirm). Never act on an unverified request.
2. If they can sign in, direct them to the in-app flow.
3. If they cannot sign in, have them recover access with password reset
   (`POST /v1/auth/forgot-password`), then delete in-app.
4. If that is impossible (lost email access, deceased subject), escalate to
   engineering and legal. There is **no admin endpoint or CLI** that
   deletes another user's account today; engineering must run
   `AccountDeletionService.deleteAccount` for the verified user id under a
   supervised, reviewed change and attach the evidence to the ticket.

### Step 2 — If the API returns 409

The user has an order in flight. Ask them to retry after it is delivered or
canceled. Do not cancel the order on their behalf to unblock deletion unless
they explicitly ask for the cancellation.

### Step 3 — Third parties

DankDash does not hold these and the API does not call their deletion APIs.
Tell the user (and record on the ticket) that they must contact:

- **Persona** (KYC inquiry) and **Veriff** (handoff ID scans) for scan images
  and verification data.
- **Aeropay** for the linked bank account.
- Drivers: the background-check provider.

### Step 4 — Confirm and close

Confirm to the user that the account is deleted, what we retain and why (the
table above), and the third-party contacts. Close the ticket with the
`deletedAt` timestamp from the API response.

## Refusals and holds

Legal counsel may hold a deletion for an active investigation, litigation
hold, tax audit or OCM investigation. The API has no hold flag: while a hold
is in force, do not complete an out-of-band deletion, and tell the user in
writing why. In-app deletions cannot currently be blocked by a hold — raise
it with engineering if a hold is placed on an active user.

## Known gaps (tracked, not implemented)

- **Cooling-off period.** Spec §8.2 calls for 30 days; deletion is
  immediate. Product/legal decision pending.
- **Operator-initiated deletion tool** for users who cannot sign in.
- **Driver records.** `drivers` (vehicle, insurance document key, payout
  account ref) and driver documents in the private bucket are not scrubbed
  by `DELETE /v1/me`; the retention period for driver documents needs a
  legal decision first.
- **Notification log.** `notifications` rows (rendered email/SMS bodies) are
  not scrubbed.
- **Provider deletion calls.** No automated Persona/Veriff/Aeropay deletion.
- **Free text on retained rows.** `orders.customer_review`,
  `order_disputes.description` and `order_disputes.resolution_note` are kept
  verbatim and can name the user or an address. Whether review text (no
  statutory retention need) is blanked on deletion, and whether dispute
  text is redacted once the dispute's refund window closes, is a
  product/legal decision. Until then, a deletion request that asks for
  these to be removed is escalated to legal.
- **Carts.** Active `carts` / `cart_items` are not deleted by
  `DELETE /v1/me`; they hold listing ids and quantities only. Carts carry an
  `expires_at`, but no scheduled job deletes expired carts today
  (`CartsRepository.deleteExpired` has no caller).
