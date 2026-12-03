# Restricted column encryption rollout

Owner: platform on-call. Background: audit 2026-12-02 finding M-17, spec §8.1,
migration `0034_data_protection`.

## What changed

These Restricted columns are now sealed by the repository layer
(`packages/db/src/column-protection.ts`) with AES-256-GCM envelope encryption
under `COLUMN_ENCRYPTION_KEY_BASE64`, one AAD context per column
(`ENCRYPTION_CONTEXT` in `packages/db/src/encryption.ts`):

| Legacy plaintext column                      | Sealed column                              | Notes                                              |
| -------------------------------------------- | ------------------------------------------ | -------------------------------------------------- |
| `users.date_of_birth`                        | `users.date_of_birth_enc`                  | repo validates YYYY-MM-DD > 1900-01-01 before seal |
| `payment_methods.aeropay_payment_method_ref` | `..._enc` + `..._hash` (HMAC index)        | hash uses `DOCUMENT_HASH_PEPPER_BASE64`            |
| `payment_methods.bank_name`                  | `payment_methods.bank_name_enc`            |                                                    |
| `dispensaries.aeropay_account_ref`           | `dispensaries.aeropay_account_ref_enc`     |                                                    |
| `drivers.aeropay_account_ref`                | `drivers.aeropay_account_ref_enc`          |                                                    |
| `age_verifications.document_dob_value`       | `age_verifications.document_dob_value_enc` |                                                    |

Every process that touches these repositories installs the cipher at boot
(`installColumnProtection`): the API's `EncryptionModule`, the workers'
`main()`, the seed, the backfill CLI and the test harnesses. A process that
has not installed it fails closed with `EncryptionError
ENCRYPTION_CONFIG_INVALID` instead of writing plaintext.

Writes set the sealed column and NULL the legacy column in the same
statement. Reads return the legacy column whenever it is non-null and decrypt
the sealed column otherwise. New code never leaves plaintext behind, so a
non-null legacy value is either a row the backfill has not reached or a write
from an old-version instance during the rolling deploy (for example a
`bank_account.linked` webhook re-linking a dispensary's bank). Either way it
is newer than the sealed value; the backfill applies the same precedence.

Residual window: an old instance that sets a legacy column to NULL on a row a
new instance already sealed leaves the stale sealed value readable. The only
such write in the previous release is account deletion
(`anonymizeAndSoftDelete` NULLs `users.date_of_birth`); the backfill in step 2
clears `date_of_birth_enc` on every soft-deleted user, so run it immediately
after the rolling deploy. The previous release has no path that unlinks a
dispensary, driver or payment-method bank reference.

## Rollout steps

1. **Deploy** migration 0034 and the application release together
   (`pnpm --filter @dankdash/db migrate`, then the api/workers deploy).
   The migration is additive; old instances still running during the rolling
   deploy keep writing plaintext, which step 2 reconciles.
2. **Backfill** once every instance runs the new release:

   ```bash
   DATABASE_URL=... COLUMN_ENCRYPTION_KEY_BASE64=... DOCUMENT_HASH_PEPPER_BASE64=... \
     pnpm --filter @dankdash/db encrypt-restricted --batch-size=500
   ```

   - Idempotent and batched (one transaction per batch,
     `FOR UPDATE SKIP LOCKED`, compare-and-set on the plaintext it read).
     Safe to interrupt and re-run.
   - Exit `0` = every column reports `remaining: 0`. Exit `3` = rows were
     locked or changed mid-run; re-run. Exit `2` = missing env. Exit `1` =
     failure (read the log; a `DECRYPTION_FAILED` means the wrong key).
   - It bumps `updated_at` on touched rows (the `updated_at` trigger fires).

3. **Verify** plaintext is gone:

   ```sql
   SELECT
     (SELECT count(*) FROM users             WHERE date_of_birth IS NOT NULL)              AS users_dob,
     (SELECT count(*) FROM payment_methods   WHERE aeropay_payment_method_ref IS NOT NULL
                                                OR bank_name IS NOT NULL)                  AS payment_methods,
     (SELECT count(*) FROM dispensaries      WHERE aeropay_account_ref IS NOT NULL)        AS dispensaries,
     (SELECT count(*) FROM drivers           WHERE aeropay_account_ref IS NOT NULL)        AS drivers,
     (SELECT count(*) FROM age_verifications WHERE document_dob_value IS NOT NULL)         AS age_verifications;
   ```

   All zeros. Re-run once more after 24 h to catch any straggler written by a
   long-lived old instance.

## Follow-up: drop the plaintext columns

Not part of 0034 by design (the drop is irreversible and must wait for the
backfill). Once step 3 has read all zeros twice, 24 h apart, open a
migration owned by the data-protection package that:

1. Re-checks the counts above inside the migration and `RAISE EXCEPTION`s if
   any is non-zero.
2. Drops `users.users_dob_realistic` (it constrains the plaintext column) and
   the six legacy columns.
3. Removes the legacy-fallback branches (`openColumn(sealed, legacy, ...)`
   second argument, the plaintext arm of `findByAeropayRef`) and the legacy
   fields from the Drizzle schema in the same PR.

Until then the legacy columns stay, NULL, as the rollback path.

## Rolling back 0034

The down migration refuses while any sealed value has no plaintext copy.
Restore first, then roll back:

```bash
pnpm --filter @dankdash/db encrypt-restricted --restore-plaintext
pnpm --filter @dankdash/db migrate:rollback
```

Restoring writes Restricted plaintext back into the database; treat it as an
incident action and re-run the forward backfill as soon as the rollback
reason is resolved.

## Key rotation

`COLUMN_ENCRYPTION_KEY_BASE64` rotation follows the version-byte plan in
`packages/db/src/encryption.ts` (introduce a v2 envelope with a key id,
dual-decrypt, re-seal with a backfill). Rotating
`DOCUMENT_HASH_PEPPER_BASE64` invalidates every `aeropay_payment_method_ref_hash`;
re-compute them in the same maintenance window or webhook lookups by ref
will miss.
