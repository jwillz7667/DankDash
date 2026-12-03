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
