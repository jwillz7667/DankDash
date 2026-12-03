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
  (auth-platform: the ticket also carries `aexp`, the `exp` of the access token used to request
  it. Realtime disconnects every socket at its token's expiry, `aexp` for tickets, so clients must
  reconnect with a fresh ticket or token. Realtime also disconnects sockets of revoked sessions
  (logout, refresh reuse, password reset, MFA change, account deletion) and removed staff.
  Realtime refuses a handshake whose `Origin` header is not in `SOCKET_CORS_ORIGINS`, on every
  transport including WebSocket; with the list empty in production every browser origin is
  refused. Handshakes without an `Origin` header (native clients) are allowed.)
- (auth-platform) 429 `RATE_LIMIT_EXCEEDED` with `details.policy` `auth-login-account` or
  `auth-mfa-account` after 5 failed passwords / codes per account in 15 minutes. MFA routes
  re-authenticating with a wrong `currentPassword` answer 403 `CURRENT_PASSWORD_INVALID`.
  `POST /v1/auth/mfa/confirm` with no or an expired pending setup answers 409
  `MFA_ENROLLMENT_NOT_STARTED`.

## Staff provisioning (owner: auth-platform; portal UI: portal-web)

- `GET /v1/me/dispensaries` returns memberships **including pending invites**, each with
  `{ dispensaryId, dispensaryName, staffRole, acceptedAt: string | null }`. (auth-platform: the
  legacy keys `id`, `displayName`, `joinedAt` are still sent alongside for the current portal.
  Dispensaries in `onboarding` are listed; `paused` / `terminated` / deleted ones are not.)
- `POST /v1/me/dispensaries/:dispensaryId/accept-invite` → 200
  `{ dispensaryId, staffRole, acceptedAt }`. Sets `acceptedAt`; if the caller's global role is
  `customer`, promotes it to the accepted staff role. Never demotes, never touches admin roles.
  (auth-platform: promotion also applies from a lower vendor tier, e.g. `budtender` accepting a
  `manager` invite becomes `manager`, so the MFA requirement follows the highest staff role.
  `driver`, `admin`, `superadmin` are never changed. 404 when there is no pending invite.)
- `POST /v1/vendor/staff` (invite) → **202** `{ status: 'invited', email, role }` for every
  well-formed request, whether or not the email has an account (no existence oracle). Replaces
  the old 201 staff-member body and the 404 for unknown emails. Self-invite stays 422 and a
  non-owner inviting `owner` stays 403. Pending invitees appear in `GET /v1/vendor/staff` with
  `firstName`/`lastName`/`lastLoginAt` null and `mfaEnabled` false until they accept.
  (auth-platform: the service does the same membership read for unknown, deleted or banned
  emails as for real accounts. A residual timing difference remains: for a real account the
  INSERT/UPDATE of the invite row still runs. Tracked as residual L-6 risk next to the roster
  oracle; closing it fully needs the write moved off the request path.)
- Vendor 403 codes: `STAFF_INVITE_PENDING` (membership not accepted), `DISPENSARY_UNAVAILABLE`
  (dispensary paused, terminated or deleted), `STAFF_ROLE_FORBIDDEN` (staff role not allowed on
  the route), `MFA_ENROLLMENT_REQUIRED` (manager/owner staff role without an `otp` token).
- Only an owner may change or remove another owner's membership; the last **accepted** owner
  can never be demoted or removed (409 `STAFF_LAST_OWNER`).
  (auth-platform: `PATCH /v1/vendor/staff/:id` raising an accepted member to a higher vendor tier
  also raises their global role, in the same transaction, so the login `mfaEnrollmentRequired`
  flag and the realtime privileged-role gate follow it. The owner-only rule is re-checked under
  the row lock: a change that races a promotion of the target to owner answers 403.)
- Portal login is allowed for any user with at least one staff membership (accepted or pending).
  Users with only pending invites land on an "Accept invitation" screen.
- Vendor authorization uses the per-dispensary `staffRole` from `VendorContext` and requires
  `acceptedAt !== null`. The global role only gates portal entry.
- `POST /v1/admin/dispensaries` accepts optional `ownerEmail`; `POST
/v1/admin/dispensaries/:id/owner` body `{ email }` attaches an accepted owner.
  (auth-platform: the owner endpoint answers 200
  `{ dispensaryId, userId, staffRole: 'owner', acceptedAt }`; unknown email → 404.)

## Checkout handoff tip (owner: checkout; consumers: checkout-web, ios)

- `POST /v1/auth/checkout-handoff` body adds optional `driverTipCents` (integer, same bounds as
  checkout tip). Echoed in the handoff claims.
- (auth-platform) The handoff token carries the issuing session's `amr`; the exchanged checkout
  access token is minted with it, so an MFA admin session keeps passing the MFA gate on
  checkout-web. A token without the claim is treated as `['pwd']`.
- `POST /v1/auth/checkout-handoff/exchange` response adds `driverTipCents: number | null`.
  checkout-web pre-selects it.
- `POST /v1/auth/checkout-handoff/exchange` response adds `userId` (uuid, the verified hand-off
  subject).
- A handoff `?handoff=` parameter replaces an existing `dd_checkout` session cookie directly only
  when there is no session or the exchanged `userId` matches the session's user. A hand-off for a
  different user is held in `dd_checkout_pending` until the customer confirms the account switch
  on `/checkout/switch-account` (L-9, login CSRF).

## Checkout, cart and addresses (owner: checkout; consumers: checkout-web, ios)

Added by the checkout work package (findings H-2, H-3, M-4, M-12). No request or response body
changed shape; these are new headers and error codes clients should handle.

- `POST /v1/carts/:id/checkout` accepts an optional `Idempotency-Key` header (1-255 printable
  ASCII, scoped to the caller). checkout-web and iOS should send a fresh key per checkout attempt
  and reuse it on retries. A retry returns the original order (201) or the same failure the first
  attempt produced (402, 502 or 409 below); reusing a key with a different cart, address or tip is
  `422 IDEMPOTENCY_KEY_REUSED`; a malformed key is `422 IDEMPOTENCY_KEY_INVALID`.
- A declined charge is `402 PAYMENT_DECLINED` with `details.orderId`; the order exists in
  `payment_failed`, its stock is back on the shelf, and the cart is gone. An unknown charge outcome
  is `502` (and replays as `502`); the order is also moved to `payment_failed` with its stock
  restored. If Aeropay did create that payment, its `payment.*` webhooks match the row by
  `order_ref` and the payment is canceled (unsettled) or refunded in full (settled); the payment
  row ends `canceled` / `refunded` with the real Aeropay id.
- `409 ORDER_NOT_PAYABLE` (`details.orderId`, `details.status`): the checkout's order stopped being
  `placed` (e.g. canceled) before its charge ran, typically on a retry that resumes a charge a
  crashed first attempt never made. Nothing is charged.
- Stock restore on `payment_failed`: checkout restores it in the failing transaction through the
  shared `order_inventory_restorations` ledger (0036 creates it `IF NOT EXISTS` with the identical
  shape, like 0029 / 0030, and its down migration does not drop it). With order-events' in-transition
  hook merged, that hook restores first and checkout's call is a no-op; neither path can
  double-restock.
- New checkout / cart errors: `409 DISPENSARY_NOT_ACCEPTING_ORDERS`, `409 LISTING_UNAVAILABLE`,
  `409 PRODUCT_UNAVAILABLE`, `422 COMPLIANCE_PRODUCT_INVALID` with
  `details.reason = 'METRC_PACKAGE_TAG_MISSING'`, `422 ADDRESS_NOT_VALIDATED`,
  `422 ADDRESS_REGION_NOT_SERVED`. Cart create/add, and a cart line PATCH that raises a quantity,
  apply the dispensary/listing/product gates too (lowering or removing a line is always allowed).
- Every cart-id route answers `410 CART_EXPIRED` once `expiresAt` has passed; the client starts
  over with `POST /v1/carts`, which returns a fresh empty cart.
- `POST/PATCH /v1/addresses` geocode server-side and may answer `422` with
  `ADDRESS_COUNTRY_NOT_SERVED`, `ADDRESS_REGION_NOT_SERVED`, `ADDRESS_NOT_GEOCODABLE`,
  `ADDRESS_OUT_OF_STATE`, `ADDRESS_IMPRECISE` or `ADDRESS_LOCATION_MISMATCH` (the pin is farther
  than `GEOCODING_MAX_DRIFT_METERS` from the street address). The stored `location` is the
  server's geocode. Addresses saved before this change have `isValidated: false` and fail
  checkout with `ADDRESS_NOT_VALIDATED` until any PATCH re-validates them; iOS should prompt the
  customer to re-confirm such an address. A Google result flagged `partial_match`, or a
  `GEOMETRIC_CENTER` without a street number, counts as `ADDRESS_IMPRECISE`. A PATCH that keeps
  losing to concurrent edits of the same address answers `409 ADDRESS_CONCURRENT_UPDATE`; reload
  and retry.

## Push tokens (owner: metrc-workers server side; ios client side)

- `POST /v1/me/push-tokens` response includes the row `id`. Registering a token deactivates any
  other user's active row with the same `apnsToken`.
- `DELETE /v1/me/push-tokens/:id` deactivates (unchanged). iOS calls it on sign-out before
  `/v1/auth/logout`, then re-registers after every sign-in.
- After a terminal 401 (no session left) iOS cannot send the DELETE; it only forgets the stored
  row id. The row is deactivated by the next sign-in's re-registration of the same `apnsToken`
  (rule above), so the server needs no extra cleanup path for it.
- Dispatch-offer push (owner: notifications, sent to `appVariant: 'driver'` rows only). The
  custom data sits at the top level of the APNs payload, next to `aps`, as strings:
  ```json
  {
    "aps": { "alert": { "title": "New delivery offer", "body": "..." }, "sound": "default" },
    "type": "dispatch.offer",
    "orderId": "<order uuid>",
    "offerId": "<dispatch_offers uuid>",
    "deepLink": "dankdasher://offer/<order uuid>"
  }
  ```
  `deepLink` is what DankDasher routes on (`DriverPushRouter`); `type` + `orderId` is its
  fallback when `deepLink` is missing or unparseable. The alert text carries no customer name,
  address or product detail. Emit exactly this shape; the client's other accepted aliases
  (`url`, `kind`, `category`, `dispatch_offer`, `offer`, `offer.new`) are tolerance, not contract.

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
  - The store build also needs the live document picker: `DocumentPickerClient.system`
    (`DankDasher/App/SystemDocumentPickerClient.swift`, PHPicker for the license photo,
    UIDocumentPicker for insurance and registration), injected in `AppEnvironment`. The package
    default `.live` throws `.unavailable`. HEIC/HEIF picks are re-encoded as JPEG by
    `PickedDocumentNormalizer` and `sizeBytes` is the final on-disk size. This binding was
    written without an Xcode toolchain, so the H-21 deploy is gated on a green DankDasher
    `xcodebuild` and `swift test` in CI plus one on-device pick of each kind.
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
- iOS sends the return `reason` as free text (≤ 280 chars, currently
  `"ID verification did not pass at handoff"`) and treats any 2xx as success, so the server
  schema should be `z.string().min(1).max(280)` (not an enum) and the response body is free.

## iOS hosts and Aeropay return page (owner: ios; consumer: checkout-web)

- Both iOS apps read their hosts from `DankDash/Config/{Debug,Release}.xcconfig` (the driver app
  includes the same files). Release: API `dankdashapi-production.up.railway.app`, realtime
  `dankdashrealtime-production.up.railway.app`, checkout `app.dankdash.com`, CDN
  `cdn.dankdash.business` (one CDN host for both apps).
- The consumer Aeropay link (`POST /v1/payment-methods/aeropay/link`) and the driver bank link
  both send `returnUrl = <checkout-web origin>/payment-methods/linked`
  (`https://app.dankdash.com/payment-methods/linked` in Release,
  `http://localhost:3002/payment-methods/linked` in Debug). **checkout-web must serve a static,
  unauthenticated page at `/payment-methods/linked`** ("Bank account linked, return to the
  app"); nothing served it before. The webhook stays the source of truth.
- The checkout handoff `exchangeUrl` must be on the host of the API's `CHECKOUT_BASE_URL`, which
  must equal the iOS checkout host above; iOS refuses to open any other host. Aeropay hosted
  pages must be on `aeropay.com` (or a subdomain), Persona pages on `withpersona.com`.

## Order events (owner: order-events)

- Every status change, including worker-originated ones, writes a row to the order transition
  outbox inside the transition transaction. The API emits `OrderTransitionedEvent` immediately
  post-commit and marks the row dispatched; a drain loop emits anything left undispatched.
  Listeners must therefore be idempotent per `(orderId, toStatus, eventId)`.
- `OrderTransitionedEvent` gains `eventId` (the `order_events` row id).

- Delivery guarantee: at-least-once onto the in-process bus only. The outbox stamps a row
  dispatched once `emitAsync` resolves. Listeners registered with `suppressErrors: true` (all
  current ones) own their own retry/backstop; the outbox does not retry them. A listener that
  needs outbox retry must register with `suppressErrors: false` (Nest defaults it to true) and rethrow; the drain then leaves the row for re-claim after its lease.
- Ordering is not guaranteed. `order:status_changed` consumers (realtime, iOS, portal) order by
  `payload.changedAt` and drop envelopes older than the status they already hold.
- A redelivered `ready_for_pickup` that meets a canceled order (`ORDER_TERMINAL_STATE`) or an
  already-dispatched one (`ORDER_INVALID_TRANSITION`) is benign for the auto-dispatch listener.
- Dispatched outbox rows are deleted after 7 days by the API drainer. Undispatched rows are
  never deleted. The audit trail is `order_events` / `order_status_history`.
- Every multi-listing row locker takes `dispensary_listings` locks in `ORDER BY id`
  (checkout `findManyByIdsForUpdate`, the in-transition inventory restore), so overlapping
  lockers queue instead of deadlocking. New lockers must do the same.
- The dispatch worker issues offers through `DispatchOffersRepository.createLiveOffer`, which
  expires the order's lapsed-but-still-`offered` rows in the insert's tx (fanning `offer:expired`)
  so the one-live-offer index never stalls a rotation.

## Inventory restoration ledger (owners: order-events, driver-lifecycle)

- `order_inventory_restorations` (PK `order_id` FK `orders` ON DELETE CASCADE, `event_id uuid NOT
NULL`, `to_status order_status NOT NULL`, `restored_at timestamptz NOT NULL DEFAULT now()`;
  `GRANT SELECT, INSERT … TO app_vendor`) is the one-shot ledger for putting an order's stock
  back. Both 0029 (order-events, in-transition hook in `OrdersRepository.applyTransition`) and
  0030 (driver-lifecycle, explicit restore on `DRIVER_RETURNED` / `STORE_CANCEL`) write it with
  `INSERT … ON CONFLICT (order_id) DO NOTHING` and only restock when the insert produced a row,
  so the two paths can never double-restock.
- Both 0029 and 0030 create the table with `CREATE TABLE IF NOT EXISTS` and the identical shape,
  so either may be applied first. Any change to the shape needs a new migration, not an edit.
- Neither down migration drops the table: the other migration may still rely on it, and dropping
  it would re-arm a second restock for every order already restored. It is additive and harmless
  when unused. Rollback runs in reverse idx order as usual.
- Restocking writers lock the affected listings in `ORDER BY id` before updating them (see
  "Order events").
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
- `VENDOR_ACCEPT` is refused with `409 ORDER_PAYMENT_PENDING` while the order has an Aeropay
  payment row Aeropay has not accepted: `initiated` with the `pending:` checkout placeholder ref
  (charge in flight or never attempted), or `failed` / `canceled`. The check runs under the order
  row lock in `OrdersRepository.applyTransitionDetailed`, and `listForDispensaryQueue` leaves such
  `placed` orders off the vendor queue. Clients show it as "payment is still processing, try
  again". If a checkout decline still finds the order past `placed`, the payment is flagged
  `payment_failed_after_accept` with the same ALERT line as the webhook path.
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

## Catalog admission, sale hours and calendar dates (owner: compliance-catalog)

- Product admission rules live in `@dankdash/compliance` (`productPotencyViolations`,
  `productPotencyViolationMessage`). Admin, vendor, menu-item and copy-on-write fork writes all
  return `422 VALIDATION_FAILED` when a gram-capped type (flower, preroll, infused_preroll, vape,
  concentrate) has `weightGramsPerUnit <= 0` (an omitted weight counts as 0), an mg-capped type
  (edible, tincture, beverage) has `thcMgPerUnit <= 0`, a beverage lacks `thcMgPerServing` /
  `servingCount`, exceeds the caps, or has `thcMgPerUnit != thcMgPerServing * servingCount`.
  Every such 422 carries `details.issues[]` of `{ path, code, message }` whose `path` is the
  offending field (create: from the request schema; patch and fork: from the merged
  persisted + patch product). Patch and fork 422s also carry `details.violations[]` of
  `{ reason, field, message, ... }`. Product potency/weight decimals accept at most 7 integer
  digits and 3 decimal places (the NUMERIC(10,3) columns); more precision is a 422 on that field.
- The migration 0027 CHECKs bind only live products (`is_active` and not soft-deleted). A legacy
  row that predates them can always be retired (`isActive: false`) or deleted, and edited while
  retired. A patch that would leave such a row live (rename, reactivate) returns the admission
  422 until the numbers are fixed in the same patch.
- A product counts as sold (type locked) if any order line was sold through one of its listings
  or names it in `order_items.product_snapshot.productId`, so the lock survives the vendor fork
  repointing the sold listings onto the fork.
- Changing `productType` on a product with any sale (in place, or via the vendor fork) returns
  `409 { code: 'PRODUCT_TYPE_LOCKED' }`. Clients should offer "create a new product" instead.
- Checkout with `scheduledFor` returns `422 { details.code: 'SCHEDULED_BEFORE_DISPATCH_WINDOW' }`
  when the slot is less than `SCHEDULED_DISPATCH_LEAD_MINUTES` after the store's (state-capped)
  opening time; `details.earliestScheduledFor` is the first acceptable slot. Slot pickers should
  start at open + lead.
- The compliance `hours` rule for a scheduled order passes only when both placement (`now`) and
  the slot are inside sale hours. Its `details` keep the fulfillment-instant shape and add
  `placement` (same shape plus `passed`) and `failedAt: ('placement' | 'fulfillment')[]`.
- `dateOfBirth` and `licenseExpiresAt` in `EvaluationContext` accept a `YYYY-MM-DD` string or a
  `Date` read by its UTC calendar fields. Age and license expiry are judged on the
  America/Chicago calendar (21 from 00:00 Chicago on the birthday, Feb 29 birthdays on Mar 1 in
  non-leap years; license invalid from 00:00 Chicago on the expiry date). `isLicenseValidAt` is
  the one helper for license validity. The `age` rule's `details` never include the DOB.

## Vendor images and catalog governance (owner: catalog-governance; consumer: portal)

Added by catalog-governance (L-10, L-11, L-12, L-14, L-16). All changes are additive or tighten
validation. One request shape changes: `contentLength` on image-upload tickets is required.

- `POST /v1/vendor/{listings,products,settings}/image-uploads` body is
  `{ contentType, contentLength }`; `contentLength` (integer bytes, 1..5 MiB) is **required**
  (422 without it). It is signed into the presigned PUT, so the browser must PUT exactly that
  many bytes. **Portal action required (portal-web):** pass `file.size` as `contentLength`
  through `request{Listing,Product,Brand}ImageUpload` and their server actions; until then
  portal image uploads get 422. Without a signed length an upload that is never bound could
  be any size (L-16). Response unchanged; `headers` still carries only `Content-Type`
  (browsers set `Content-Length` themselves). The presigned URL lives 120 s (`expiresAt`);
  re-request the ticket if the upload stalls. Until it expires the URL can re-PUT the same key,
  but only a body of the same length and type.
- Image keys are `dispensaries/<dispensaryId>/<brand|listings|products>/<uuidv7>.<jpg|png|webp>`.
  On PATCH/POST, every key not already on the row must match that shape for the caller's own
  dispensary (listings: `listings` family only; products and brand: any family) and must be an
  uploaded object of at most 5 MiB with the matching content type, else 422 (an oversized or
  mistyped object written within the last few minutes is deleted; an older one, which another
  row may reference, is refused and left in place). Keys already persisted on the row are accepted unchanged.
- Vendor product forks: a fork keeps its source's `productType`, `thcMgPerUnit`,
  `cbdMgPerUnit`, `weightGramsPerUnit`, `servingCount`, `thcMgPerServing`; a vendor patch that
  changes them is 422. Equal values are accepted but never written: the fork keeps whatever the
  source holds, including an admin correction that lands concurrently. A fork whose source was taken down
  cannot be re-activated (422). Admin corrections and takedowns on the source cascade to forks.
- `GET /v1/admin/products?ownership=all|shared|vendor&dispensaryId=&includeDeleted=&limit=&offset=`
  → 200 `{ products: [ProductResponse without labResults + createdByDispensaryId,
sourceProductId, isActive, deletedAt], page: { limit, offset, total } }`.
- Deleting a listing releases its SKU. `PATCH /v1/vendor/listings/:id { isActive: true }` on a
  deleted listing whose SKU was reused returns `409 LISTING_SKU_TAKEN`.

## Restricted column protection (owner: data-protection)

Added by the data-protection package (migration 0034, M-17). Other packages must follow it when
they touch these tables.

- `users.date_of_birth`, `payment_methods.aeropay_payment_method_ref` / `bank_name`,
  `dispensaries.aeropay_account_ref`, `drivers.aeropay_account_ref` and
  `age_verifications.document_dob_value` are sealed into `*_enc bytea` columns by the repositories.
  The public row types (`User`, `PaymentMethod`, `Dispensary`, `Driver`, `AgeVerification`) keep
  the plaintext field names; the `*_enc` / `*_hash` columns never leave the repository.
- Write these fields **only through the repositories** (`UsersRepository.create/update`,
  `PaymentMethodsRepository.create/updateBankAccountDetails`, `DispensariesRepository.create/update`,
  `DriversRepository.create/update`, `AgeVerificationsRepository.record/recordIdempotent`). Raw SQL
  or `db.insert(schema.x)` writes of the legacy plaintext columns are not allowed in new code.
- Any new process that uses these repositories must call `installColumnProtection({ encryption,
hasher })` from `@dankdash/db` at boot (the API's `EncryptionModule` and workers' `main()` do).
  Test harnesses use `installTestColumnProtection()` from `@dankdash/db/testing`. Without it the
  repositories throw `EncryptionError('ENCRYPTION_CONFIG_INVALID')`.
- New Restricted columns register their AAD context in `ENCRYPTION_CONTEXT`
  (`packages/db/src/encryption.ts`) and, if they need equality lookup, a blind-index context in
  `DOCUMENT_HASH_CONTEXT`.
- `UsersRepository.findById` etc. now throw on a ciphertext that fails authentication instead of
  returning the row; there is no silent null.
- Read precedence during the transition: a non-null legacy plaintext column wins over the sealed
  value (only a pre-backfill row or an old-version instance can hold plaintext after 0034, so it is
  the newer value). The `encrypt-restricted` backfill applies the same rule.

## Logging (owner: data-protection)

- L-16 is split. data-protection fixed the Sentry scrubbing and pino redaction depth. The upload
  size half ("upload size limit client-side only", `packages/storage/src/r2.ts`) is not fixed by
  data-protection: the signed-length presigned PUT primitive in `packages/storage` came from
  driver-lifecycle (driver documents, see "Driver documents"), and catalog-governance adopted it
  for vendor image uploads (see "Vendor images and catalog governance"). The portal client
  sending `contentLength` is the remaining piece, owned by portal-web.

- Nest `Logger` instances in the API now write through pino (`NestPinoLogger`), so pino redaction
  applies. Both call shapes work: `logger.warn({ fields }, 'message')` and
  `logger.error('message', stack)`.
- Never interpolate Restricted identifiers (refs, verification ids, DOB, secrets, tokens) into a
  log message string; ESLint rejects it. Log them as structured fields, or log
  `logFingerprint(value)` from `@dankdash/config` for correlation.

## Append-only tables and the seed (owner: data-protection)

- `order_events`, `order_status_history`, `audit_log`, `ledger_entries` and all their partitions
  reject `TRUNCATE` (migration 0034). Packages adding a new append-only table should add it to
  `dankdash_protect_append_only_partitions()` in their own migration.
- `dankdash_rollover_monthly_partitions()` calls `dankdash_protect_append_only_partitions()` itself
  (0034 redefines it), so partitions it creates are guarded however it is invoked. A migration that
  redefines the rollover must keep that call; one that creates partitions by hand must call
  `dankdash_protect_append_only_partitions()` afterwards.
- Test harnesses truncate through `truncateIncludingAppendOnly(sql, statement)` /
  `truncateIncludingAppendOnlyDb(db, statement)` from `@dankdash/db`.
- The seed CLI runs only with `NODE_ENV` in `development|test` **and** `DANKDASH_ALLOW_SEED=1`.

## Data export and account deletion (owner: data-protection)

- `GET /v1/me/export` (authenticated, any role) → 200 JSON `DataExportResponse`
  (`apps/api/src/modules/identity/dto/data-export.dto.ts`, `formatVersion: 1`), header
  `Cache-Control: no-store`, rate limit 3/hour/user (429). Deleted/unknown user → 404. Clients that
  add an "Export my data" entry point consume this shape as-is.
- `DELETE /v1/me` response is unchanged (`{ deletedAt }`, 409 `ACCOUNT_HAS_ACTIVE_ORDERS`). It now
  additionally scrubs addresses, payment-method bank linkage, KYC provider ref and session
  IP/user agent, and deletes push tokens. Clients still call `DELETE /v1/me/push-tokens/:id` on
  sign-out as before; deletion makes that call unnecessary afterwards but harmless.

## Row-level security (owner: rls, migration 0035)

- Every pool states its RLS default. `createPoolFromEnv(env, logger, { rlsContext })` now takes a
  required third argument; API, workers, realtime, seed and the migration runner pass
  `rlsContext: 'system'`. `createPool({ rlsContext })` defaults to `'none'`, and a session with no
  context sees **no** rows of the RLS tables (fail closed). Any new process or script that reads
  tenant tables must pass `'system'` or run its work inside `withRlsScope(...)`.
- RLS tables (all `FORCE ROW LEVEL SECURITY`, policies apply to every role): `orders`,
  `order_items`, `cart_items`, `dispensary_listings`, `dispensary_staff`, `payouts`,
  `payment_transactions`, `promo_codes`, `promo_redemptions`. A migration adding tenant data
  adds its own policy using `public.dankdash_rls_dispensary_row(<dispensary uuid>)` or
  `public.dankdash_rls_order_row(<order uuid>)` and FORCEs RLS.
- GUCs (transaction-local, written only by `@dankdash/db`): `app.rls_context` in
  `system | vendor | user`; `app.current_dispensary_id` (when set, binds every dispensary-owned
  row whatever the context); `app.current_user_id` (when set, binds `cart_items`).
- The API sets the scope per request in `DbRlsScopeInterceptor` (global, registered by
  `DrizzleModule`): vendor routes run in `vendor` scope for the `X-Dispensary-Id` dispensary,
  other authenticated non-admin principals in `user` scope, admins/public on the `system`
  default. Services do not set GUCs themselves; a service that wants its own guarantee wraps its
  work in `withRlsScope(...)` (VendorListingsService and VendorPromotionsService do), never
  `set_config`.
- Coverage boundary (review decision, option (b)): the API pool defaults to `system`, so guards,
  admin/public/webhook routes, non-http contexts and non-request work get no database-tier
  isolation. The `user` scope narrows only `cart_items`; customer and driver access to `orders`,
  `order_items`, `payment_transactions` and `payouts` relies on the app-layer filters alone.
  Full database-tier isolation applies to vendor routes. `rls.enforcement.test.ts` pins both
  sides; a change to either must update this entry and the runbook's "What RLS covers".
- Deviation from the work-package brief (request-scoped transaction): scopes are request-scoped
  but transactions are not. Inside a scope each statement, or each `db.transaction`, runs in its
  own transaction that starts with `SET LOCAL`. One transaction per request would move existing
  commit points (e.g. a refund marked `failed` before a `PaymentError` would roll back with the
  error, and `OrderTransitionedEvent` would fire before its order commits).
- Pool cost of the deviation above: inside a scope each statement takes a pooled connection to
  itself for one pipelined round trip, so a request that fans out with `Promise.all` holds one
  connection per concurrent query. The runbook ("Pool sizing") sets `DATABASE_POOL_SIZE=20` for
  the API at cutover and asks for a staging load test of the vendor portal first.
- Production and staging refuse to boot as a SUPERUSER or BYPASSRLS role
  (`DATABASE_ROLE_UNSAFE`). Deliberate deviation from the brief, which named production only:
  staging runs the production role layout so a misprovisioned role fails there first. The
  runbook therefore provisions staging before the release reaches it.
- The boot check's `ownsTenantTables` is true when the role owns, or is a member of the owner of,
  any table in `RLS_ENFORCED_TABLES` (`pg_has_role(..., 'MEMBER')`). A migration that FORCEs RLS
  on a new table adds it to that list.
- Release: role setup, ownership transfer and grants can go out early, but the switch of
  `DATABASE_URL` to `dankdash_app` / `dankdash_owner` ships in the same deploy as the 0035 release
  (a pre-0035 release on `dankdash_app` matches no policy and sees nothing). Rollback to a
  pre-0035 release points the services back at `postgres` first. Procedure:
  `docs/runbooks/database-roles.md`.
- Tests: the `apps/api` suite runs the app as a role from `TestDatabase.createAppRole()`
  (`dankdash_app` privileges). Every `apps/workers` integration suite runs job code as a role
  from `TestDatabase.createOwnerRole()` (the runbook's owner layout, built by
  `ownerRoleProvisioningStatements`) in the `system` context. Fixtures keep the superuser
  `TEST_DATABASE_URL`.
