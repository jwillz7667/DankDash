# Driver location archives: move out of the public bucket

Audit finding H-19 (2026-12-02). Until this fix, the weekly partition
job wrote `driver_location_history` archives to the **public** product
image bucket (`R2_BUCKET_NAME`, served through `R2_PUBLIC_BASE_URL`)
under predictable keys:

```
archives/driver_location_history/driver_location_history_<yyyy>w<ww>.parquet
```

Anyone who guessed a key could download a week of every driver's GPS
trail, including where each driver starts and ends the day. The workers
now write archives only to the private bucket (`R2_PRIVATE_BUCKET_NAME`)
and refuse to archive at all when that bucket is unset or equals the
public one (partitions are then retained in Postgres, not dropped).

This runbook covers the one-time cleanup of archives that already landed
in the public bucket.

## Before you start

- You need Cloudflare R2 admin access for the account in `R2_ACCOUNT_ID`
  and an S3-compatible CLI (`aws` or `rclone`) configured with an R2 API
  token that can read the public bucket and write the private one.
- Treat every object under `archives/` in the public bucket as
  **Restricted** data (spec §8.1): do not download it to a laptop, do not
  paste contents anywhere.
- Open an incident ticket. Exposure of driver location history may be a
  notifiable privacy event; legal decides, not on-call.

## 1. Create and configure the private bucket

1. Create a bucket, e.g. `dankdash-prod-private`, with **no public
   access** and **no custom domain**. Confirm in the R2 dashboard that
   "Public access" shows "Not allowed".
2. Set `R2_PRIVATE_BUCKET_NAME` on the workers service (and the API, which
   uses the same bucket for driver documents). It must differ from
   `R2_BUCKET_NAME`; the workers refuse to archive otherwise.
3. Redeploy the workers. On boot there must be no
   `workers.archive_disabled` log line.

## 2. Close the public exposure immediately

Do this before copying, so the window closes even if the copy takes time.

- Add a Cloudflare WAF / R2 custom-domain rule that blocks
  `/archives/*` on the public domain, **or** temporarily disable public
  access on the public bucket if nothing else depends on it right now.
- Verify from outside the network:
  `curl -sI "$R2_PUBLIC_BASE_URL/archives/driver_location_history/<a known key>"`
  must not return `200`.

## 3. Inventory

```
aws s3 ls "s3://$R2_BUCKET_NAME/archives/driver_location_history/" \
  --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com" --recursive
```

Record the key list and object count in the incident ticket. Also pull
the R2 access logs (or Cloudflare analytics for the public domain) for
the `archives/` prefix since the first archive date: this is the evidence
of whether anything was downloaded.

## 4. Copy to the private bucket and verify

```
aws s3 sync "s3://$R2_BUCKET_NAME/archives/driver_location_history/" \
  "s3://$R2_PRIVATE_BUCKET_NAME/archives/driver_location_history/" \
  --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
```

For every key, compare size and ETag between the two buckets (the sync
output plus a second `aws s3 ls` of the private prefix). Do not continue
until counts and sizes match.

## 5. Delete from the public bucket

```
aws s3 rm "s3://$R2_BUCKET_NAME/archives/driver_location_history/" --recursive \
  --endpoint-url "https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
```

Re-run the inventory command against the public bucket: it must list
nothing. Then remove the temporary WAF rule from step 2 only if the
public bucket no longer has an `archives/` prefix at all.

## 6. Close out

- Note in the incident: object count moved, verification result,
  access-log findings, and the time the exposure was closed.
- Confirm the next weekly partition run (Sunday 03:30 America/Chicago)
  logs `partition management: archived` with a key in the private
  bucket.
