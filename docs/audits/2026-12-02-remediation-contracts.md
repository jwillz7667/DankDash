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
