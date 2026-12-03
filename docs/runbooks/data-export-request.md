# Data subject access (export) request

Owner: privacy on-call. Background: spec §8.2, audit 2026-12-02 M-19.

## Purpose

A customer, driver or dispensary user asks for a copy of the personal data
DankDash holds about them (Minn. Stat. § 325O portability right; Apple App
Store guideline 5.1.1). We must deliver within 30 days of verifying the
request.

Export and deletion are separate requests. If the user wants both, export
first.

## What the code does today

**`GET /v1/me/export`** returns the signed-in user's data as one JSON
document.

- Controller: `apps/api/src/modules/identity/identity.controller.ts`
  (`exportMe`).
- Assembly: `apps/api/src/modules/identity/data-export.service.ts`
  (`DataExportService.exportForUser`), all reads in one
  REPEATABLE READ, READ ONLY transaction so the snapshot is consistent.
- Shape: `apps/api/src/modules/identity/dto/data-export.dto.ts`
  (`formatVersion: 1`).
- Response header `Cache-Control: no-store`; rate limit 3 per hour per user
  (429 beyond).
- A deleted account gets 404 (it cannot sign in anyway).

Included (the subject's own data):

| Section                                               | Contents                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `profile`                                             | name, email, phone, **DOB (decrypted)**, role, status, KYC date/provider           |
| `addresses`                                           | every address ever saved, including deleted ones, with coordinates                 |
| `paymentMethods`                                      | type, bank name, last4, status (not the Aeropay processor reference)               |
| `orders`                                              | every order with line items, delivery-address snapshot, payments                   |
| `orders[].rating`                                     | the subject's overall/dispensary/driver ratings and review text                    |
| `orders[].dispute`                                    | disputes the subject opened: category, description, status, resolution note        |
| `orders[].promoCodeId`                                | the promo applied (the redemption); `discountCents` is the amount applied          |
| `ageVerifications`                                    | context, provider, provider session id, outcome, document DOB                      |
| `identityDocuments`                                   | type, issuing region, verification status (not the number hash)                    |
| `sessions`                                            | sign-in sessions with IP address and user agent                                    |
| `favorites`, `pushDevices`, `notificationPreferences` |                                                                                    |
| `driverProfile`                                       | drivers only: vehicle, insurance expiry, background-check date, payout-linked flag |
| `staffMemberships`                                    | vendor users only: dispensary and role                                             |

Excluded on purpose: password hash, MFA secret, refresh-token and
document-number hashes, the Aeropay processor reference, scan-image storage
keys, other people's personal data (orders carry the driver's user id, never
the driver's name), and push-token values.

## Procedure

### Step 0 — Triage

Within 1 business day: open a `PRIVACY-EXP` ticket with subject type,
inbound channel and verification evidence.

### Step 1 — Verify

- The strong path is the user's own authenticated session: they call the
  endpoint themselves, so no operator ever handles the data.
- For email/letter requests, verify control of the account-of-record email
  (reply-to-confirm). Drivers and vendor users additionally need an
  out-of-band phone confirmation. Never act on an unverified request.
- Third-party requests (executor of a deceased subject) go to legal first.

The 30-day clock starts at verification.

### Step 2 — Produce the export

The endpoint exists, but neither the iOS apps nor the portal expose an
"Export my data" button yet, so users cannot reach it on their own. Until a
client entry point ships, every export is operator-assisted:

1. Escalate the verified ticket to engineering. There is **no admin
   endpoint or CLI** that exports another user's data; engineering runs
   `DataExportService.exportForUser` for the verified user id under a
   supervised, reviewed change (the same code path `GET /v1/me/export`
   uses, so the content is identical).
2. Deliver the JSON through an expiring, access-controlled link sent to the
   account-of-record email. Never attach the JSON to an email: it contains
   the user's DOB.

### Step 3 — Third-party data

Tell the user what we do not hold and where to ask:

- Persona (KYC inquiry, ID images), Veriff (handoff scan images) — the
  `ageVerifications[].providerSessionId` values identify their sessions.
- Aeropay (bank account and routing details).
- Drivers: the background-check provider.

### Step 4 — Close

Record on the ticket the delivery date and channel. Keep the request record
(not the export) for 7 years.

## Refusals

Under § 325O a request may be refused or charged if manifestly unfounded or
excessive (for example repeated requests within 6 months), or delayed where
disclosure would compromise an investigation or litigation. Legal counsel
decides; the refusal letter states the basis and the appeal route (MN
Attorney General).

## Known gaps (tracked, not implemented)

- In-app / portal "Export my data" entry point.
- Operator tooling for subjects who cannot sign in.
- Vendor-user back-office action history (`audit_log`) is not included.
- Notification history (`notifications`) is not included.
- Carts (`carts`, `cart_items`) are not included. Carts are transient
  (they carry an `expires_at`) and are not records of a sale.
- `promo_redemptions` rows are not exported as such; each one is 1:1 with an
  order and is represented by `orders[].promoCodeId` plus
  `orders[].discountCents`.
- Disputes opened by someone other than the subject on the subject's order
  are not included (they are the opener's data).
