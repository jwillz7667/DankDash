# Disaster recovery — Postgres restore

Owner: platform on-call. Background: spec §10.3 (RTO 1 hour, RPO 5 minutes),
audit 2026-12-02 M-19.

## What actually exists

| Layer                                   | Status                                                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Railway managed Postgres backups / PITR | **The only automated backup.** Configured in the Railway dashboard, not in this repo.                       |
| Nightly logical dump to R2              | **Not implemented.** There is no backup job in `apps/workers` and no CI workflow that runs `pg_dump`.       |
| `scripts/dr-restore.sh`                 | Implemented. Restores an **encrypted pg_dump** from R2 into a non-production DSN and runs integrity checks. |

So the RPO target (5 minutes) can only be met by Railway's point-in-time
recovery. `scripts/dr-restore.sh` is usable for drills and for restoring a
dump that an operator produced by hand (below).

## Key material a restore depends on

A database restore alone is not enough to run the app. Escrow these in the
secret manager alongside the backups and confirm they are retrievable at
every drill:

- `COLUMN_ENCRYPTION_KEY_BASE64` — decrypts every sealed Restricted column
  (`users.date_of_birth_enc`, payment-method / dispensary / driver Aeropay
  refs, bank names, ID-document DOB, MFA secrets, Metrc and POS
  credentials). Without it those columns are unrecoverable ciphertext.
- `DOCUMENT_HASH_PEPPER_BASE64` — computes license/document-number hashes
  and the payment-method blind index; without it lookups by those values
  silently miss.
- `BACKUP_ENCRYPTION_KEY` — decrypts the dump files (when dumps exist).

## Path A — Railway point-in-time recovery (real disasters)

1. **Stop the bleeding.** Scale the api and workers services to zero in the
   Railway dashboard (there is no maintenance-mode workflow in this repo).
2. In Railway, restore the Postgres service to a **new** service at the
   target timestamp (just before the incident). Do not restore over the
   broken instance.
3. Run the integrity checks below against the new instance.
4. Point `DATABASE_URL` for api, realtime and workers at the new instance
   and scale them back up.
5. Smoke test: sign in as a known test account and call `GET /v1/me` — a
   200 with a DOB proves the restored rows decrypt with the current
   `COLUMN_ENCRYPTION_KEY_BASE64`.
6. Decommission the broken instance only after the incident review.

RTO is measured from when production broke to when the api serves traffic
again.

## Path B — restore a logical dump (drills, or an operator-made dump)

### Producing a dump (manual until a backup job exists)

```bash
pg_dump --format=custom --no-owner --no-privileges "$SOURCE_DSN" \
  | openssl enc -aes-256-cbc -pbkdf2 -salt -k "$BACKUP_ENCRYPTION_KEY" \
  > "dankdash-$(date -u +%FT%H%M%SZ).dump.enc"
aws s3 cp dankdash-*.dump.enc "s3://dankdash-backups/postgres/manual/" \
  --endpoint-url "$AWS_ENDPOINT_URL"
```

The `openssl` parameters must match the decrypt step in
`scripts/dr-restore.sh` (`aes-256-cbc -pbkdf2`). The dump still contains
sealed Restricted columns as ciphertext; it does not contain the keys.

### Restoring

```bash
export BACKUP_URI="s3://dankdash-backups/postgres/manual/<file>.dump.enc"
export STAGING_DSN="postgres://..."         # must not contain prod/production
export BACKUP_ENCRYPTION_KEY="..."
export AWS_ACCESS_KEY_ID="..." AWS_SECRET_ACCESS_KEY="..." AWS_ENDPOINT_URL="..."
./scripts/dr-restore.sh
```

The script refuses DSNs containing `prod`/`production`, drops and recreates
the `public` schema on the target, restores, runs integrity checks and
prints elapsed time (RTO) and the newest `order_events` timestamp (RPO).
Exit codes: 1 preflight, 2 fetch, 3 decrypt, 4 restore, 5 integrity.

## Integrity checks (both paths)

```sql
SELECT
  (SELECT count(*) FROM users)        AS users,
  (SELECT count(*) FROM dispensaries) AS dispensaries,
  (SELECT count(*) FROM orders)       AS orders,
  (SELECT count(*) FROM order_events) AS order_events,
  (SELECT count(*) FROM payouts)      AS payouts;

-- RPO actual
SELECT max(occurred_at) AS most_recent_event, now() - max(occurred_at) AS rpo_actual
FROM order_events;

-- Migrations: the newest applied migration must match the deployed release.
SELECT idx, tag, applied_at FROM dankdash_schema_migrations ORDER BY idx DESC LIMIT 3;

-- Append-only guards survived the restore (migration 0034).
SELECT count(*) FROM pg_trigger WHERE tgname LIKE '%_no_truncate';  -- expect > 0

-- Extensions
SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto', 'postgis', 'citext');
```

`pnpm --filter @dankdash/db migrate:status` against the restored DSN shows
the same information plus checksum drift.

## Recording a drill

Append to `PROGRESS.md`: backup source and age, restore elapsed (RTO), RPO
actual, check results, and whether the key-escrow check passed.

## Known gaps (tracked, not implemented)

- Automated nightly encrypted logical dump to R2 (spec §10.3).
- A maintenance-mode switch for the api.
