-- Rollback for 0033_auth_platform.
-- Drops the MFA hardening columns. A pending enrollment is abandoned (the
-- user restarts /mfa/setup); replay protection and session amr tracking
-- are lost until the migration is re-applied.
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_mfa_last_used_step_nonneg";
--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_mfa_pending_consistent";
--> statement-breakpoint
ALTER TABLE "users"
  DROP COLUMN IF EXISTS "mfa_last_used_step",
  DROP COLUMN IF EXISTS "mfa_pending_expires_at",
  DROP COLUMN IF EXISTS "mfa_pending_secret_enc";
--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT IF EXISTS "sessions_amr_known";
--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN IF EXISTS "amr";
