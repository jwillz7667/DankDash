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
  - Keys are `drivers/<userId>/documents/<kind>/<uuidv7>.<jpg|png|pdf>`. The presigned PUT
    signs both `Content-Type` and the exact `Content-Length` (`contentLength` from the request);
    the client must PUT exactly that many bytes with that content type. URL TTL 300 s.
  - Each application entry is verified: key under the caller's own prefix AND the matching
    upload kind (`drivers_license` → `license`, `vehicle_insurance` → `insurance`,
    `vehicle_registration` → `registration`), object exists, 1 B ≤ size ≤ 10 MiB, stored
    content type allowed and equal to the entry's `mimeType`, exactly one entry per kind: all
    three kinds are required.
    Failure: `422 DRIVER_DOCUMENT_INVALID` with `details.kind` and `details.reason` in
    `foreign_key | missing_kind | not_uploaded | size | content_type | duplicate_kind`. Persisted on
    `drivers.license_doc_key` / `insurance_doc_key` / `registration_doc_key`.
  - Without `R2_PRIVATE_BUCKET_NAME` both endpoints answer `503 FEATURE_DISABLED` (no fallback
    to the public bucket). The upload endpoint has the same caller rule as the application
    (customer, or a user with an existing application).
- Release dependency (H-21). Builds of the driver app that predate the upload flow send a local
  filename as `storageKey` and fail every application with `foreign_key` (and a missing kind).
  There is no transition mode: accepting unverified keys would let an applicant point the
  application at any object. So the iOS upload flow (`fix/ios`, `DriverDocumentUploadClient`,
  which always sends all three kinds) must be in the store build that drivers are told to use
  before this API ships, and `R2_PRIVATE_BUCKET_NAME` must be set in every environment first,
  otherwise both endpoints answer 503.
- `POST /v1/driver/applications` is for `customer` accounts only: any other role gets
  `403 DRIVER_APPLICATION_FORBIDDEN` (an existing application of the same user is still
  idempotent). The role is NOT changed at apply time; the applicant stays `customer` until an
  admin activation (`PATCH /v1/admin/drivers/:id` setting `backgroundCheckPassedAt`) promotes
  `customer` → `driver` in the same transaction. `GET /v1/driver/me` works for the pending
  `customer` applicant.
- Stale role after activation: a driver route reached with a pre-promotion (customer) access
  token answers `403 { code: 'DRIVER_ROLE_CHANGED' }`. The client refreshes its session
  (`POST /v1/auth/refresh` re-reads the role) and retries the request once.

## Driver order exits (owner: driver-lifecycle; consumers: ios, portal)

- `POST /v1/driver/orders/:id/return` body `{ reason }` fires `DRIVER_RETURNED` from
  `id_scan_failed` (and the other states the machine allows), frees the driver, restocks.
  - `reason` is required (1–280 chars); an optional `location` fix (same shape as `depart`) may
    be sent. 201 with the `DriverOrderDetailResponse` (status `returned_to_store`), like the
    other driver order transitions.
  - The machine allows it from `id_scan_failed` and `id_scan_passed` (the latter for a handoff
    the sale window closed on, see below).
- `POST /v1/vendor/orders/:id/cancel` body `{ reason }` fires `STORE_CANCEL`.
  - Legal from `accepted`, `prepping`, `ready_for_pickup`, `awaiting_driver`. 200 with the same
    `{ id, status, statusChangedAt }` shape as the other vendor transitions. Expires live dispatch
    offers, records `canceledBy` / `cancelReason`, restocks.
- `POST /v1/driver/orders/:id/id-scan-session` returns `409 ID_SCAN_ATTEMPTS_EXHAUSTED` after 3
  failed attempts per order; the client then offers only "Return to dispensary".
  - "Failed attempt" = one `age_verifications` row with `passed = false` for the order
    (Veriff declined / resubmission / expired, or the server-side age/name check refused).
    One row per Veriff session: a resubmission / expired row is rewritten by that session's
    final decision, so a session that ends approved stops counting.
  - Resubmission / expired leave the order in `id_scan_pending`, where `DRIVER_RETURNED` is
    illegal. When the cap is reached on such an order (by the decision itself, or by an
    `id-scan-session` request against it), the server first fires `ID_SCAN_FAILED` with event
    payload `reason: 'attempts_exhausted'`, so the order is in `id_scan_failed` and the return
    route works. The 409 is still returned to the session request.
- Delivery-time sale hours (H-4): `POST /v1/driver/orders/:id/delivery-confirm` returns
  `422 COMPLIANCE_HOURS_VIOLATION` outside the dispensary's effective sale window. An approved
  scan outside the window lands in `id_scan_failed` with event payload
  `reason: 'outside_sale_hours'`. Either way the client offers "Return to dispensary".
- Door ID checks (C-4): an approved Veriff decision whose document holder is under 21 or whose
  name does not match the order's customer lands in `id_scan_failed` with event payload
  `reason: 'handoff_<underage|name_mismatch|person_missing|dob_missing|dob_invalid|document_name_missing|recipient_name_missing>'`.
- Driver custody: `depart` sets the driver status to `en_route_dropoff`; `delivery-confirm`,
  `return` and `cancel` release the driver (`current_order_id = null`, status `online`) in the
  same transaction as the order transition.
- `POST /v1/admin/drivers/:id/release` (admin/superadmin) body `{ reason }` recovers a driver
  wedged on a finished order: clears `current_order_id` and sets status `online` (open shift) or
  `offline`. `409 DRIVER_BUSY_WITH_ORDER` while the held order is still active (product in the
  car).

## Order events (owner: order-events)

- Every status change, including worker-originated ones, writes a row to the order transition
  outbox inside the transition transaction. The API emits `OrderTransitionedEvent` immediately
  post-commit and marks the row dispatched; a drain loop emits anything left undispatched.
  Listeners must therefore be idempotent per `(orderId, toStatus, eventId)`.
- `OrderTransitionedEvent` gains `eventId` (the `order_events` row id).

## Inventory restoration ledger (owners: order-events, driver-lifecycle)

- `order_inventory_restorations` (PK `order_id`, `event_id`, `to_status`, `restored_at`) is the
  one-shot ledger for putting an order's stock back. Both 0029 (order-events, in-transition hook)
  and 0030 (driver-lifecycle, explicit restore on `DRIVER_RETURNED` / `STORE_CANCEL`) write it with
  `INSERT … ON CONFLICT (order_id) DO NOTHING` and only restock when the insert produced a row, so
  the two paths can never double-restock.
- 0030 creates the table with `CREATE TABLE IF NOT EXISTS` (identical shape). 0029 must also use
  `IF NOT EXISTS` so a database that applied 0030 first still migrates.
- Neither down migration drops the table: dropping it would re-arm a second restock for every order
  already restored, and the other migration may still be writing it. It goes only when both 0029
  and 0030 are rolled back, by hand.
- There is exactly one Drizzle definition, `orderInventoryRestorations` in
  `packages/db/src/schema/orders.ts`, owned by order-events. driver-lifecycle's
  `OrderInventoryRestorationsRepository` uses raw SQL and declares no table, so the two branches
  merge without a duplicate definition.
- Merge gate: before `fix/driver-lifecycle` merges, confirm on the `fix/order-events` head that
  0029 still says `CREATE TABLE IF NOT EXISTS "order_inventory_restorations"` and that
  `0029_order_transition_outbox.down.sql` does not drop it (both true at `ed63d64`). Merging
  `fix/order-events` first removes the ordering risk entirely.

## Merge prerequisites for driver-lifecycle

- `fix/data-protection` (0034) merges first, or in the same release. The door scan writes the
  document DOB (Restricted) to `age_verifications.document_dob_value`; only 0034 plus its
  repository-level sealing keeps it out of plaintext. When the two meet, the sealing must also
  cover `AgeVerificationsRepository.recordDecision` (added by driver-lifecycle): both the
  inserted values and the `ON CONFLICT … DO UPDATE SET` clause write `document_dob_value = NULL`
  and the sealed `document_dob_value_enc`.
- `fix/order-events` before or with driver-lifecycle (ledger above).
- The iOS upload flow and `R2_PRIVATE_BUCKET_NAME` (driver documents above).
