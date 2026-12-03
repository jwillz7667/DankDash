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
