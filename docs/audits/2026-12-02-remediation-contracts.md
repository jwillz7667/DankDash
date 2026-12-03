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
