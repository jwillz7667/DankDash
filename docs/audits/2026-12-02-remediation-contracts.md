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
  size half ("upload size limit client-side only", `packages/storage/src/r2.ts`) is **not** fixed
  by data-protection: the signed-length presigned PUT primitive belongs to `packages/storage` and
  is being added by driver-lifecycle for driver documents (see "Driver documents"). Adopting it
  for vendor image uploads (catalog, listings and settings upload services, plus the portal
  client sending `contentLength`) is open and owned by the storage package.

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
