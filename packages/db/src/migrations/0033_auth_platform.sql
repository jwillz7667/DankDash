-- ============================================================================
-- DankDash — 0033_auth_platform
--
-- Server-side MFA and TOTP hardening (audit 2026-12-02: H-15, L-5).
--
--   sessions.amr                — authentication methods the session was
--                                 established with ('pwd', 'otp'). Minted into
--                                 the access token's `amr` claim and carried
--                                 over on every refresh, so a session opened
--                                 with a password alone can never be refreshed
--                                 into an MFA session. Existing rows default to
--                                 {pwd}: we cannot prove an older session saw a
--                                 second factor, so privileged users re-login.
--
--   users.mfa_pending_secret_enc — server-generated TOTP secret awaiting
--   users.mfa_pending_expires_at   confirmation (AES-GCM envelope, same as
--                                 mfa_secret_enc). Replaces the old flow where
--                                 the client sent the secret back on confirm.
--                                 Both NULL or both set.
--
--   users.mfa_last_used_step     — last accepted TOTP time step (unix/30). A
--                                 code for a step <= this value is a replay and
--                                 is refused; the advance is a conditional
--                                 UPDATE so two concurrent submissions of one
--                                 code cannot both win.
--
-- Additive only. The CHECK constraints hold for every existing row (new
-- columns are NULL / defaulted), so they are added VALID.
-- ============================================================================

ALTER TABLE "sessions"
  ADD COLUMN "amr" text[] NOT NULL DEFAULT ARRAY['pwd']::text[];
--> statement-breakpoint
ALTER TABLE "sessions"
  ADD CONSTRAINT "sessions_amr_known" CHECK (
    cardinality("amr") >= 1 AND "amr" <@ ARRAY['pwd', 'otp']::text[]
  );
--> statement-breakpoint
ALTER TABLE "users"
  ADD COLUMN "mfa_pending_secret_enc" bytea,
  ADD COLUMN "mfa_pending_expires_at" timestamptz,
  ADD COLUMN "mfa_last_used_step" bigint;
--> statement-breakpoint
ALTER TABLE "users"
  ADD CONSTRAINT "users_mfa_pending_consistent" CHECK (
    ("mfa_pending_secret_enc" IS NULL) = ("mfa_pending_expires_at" IS NULL)
  );
--> statement-breakpoint
ALTER TABLE "users"
  ADD CONSTRAINT "users_mfa_last_used_step_nonneg" CHECK (
    "mfa_last_used_step" IS NULL OR "mfa_last_used_step" >= 0
  );
