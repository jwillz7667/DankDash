/**
 * /v1/auth/mfa/* and /v1/auth/socket-ticket DTOs (contracts doc
 * "Auth and MFA", audit L-5 / H-15 / M-6).
 *
 *   POST /v1/auth/mfa/setup     body { currentPassword }
 *                               → 200 { otpauthUrl, secretBase32, expiresAt }
 *                               The SERVER generates the secret and stores it
 *                               encrypted as a pending secret for 10 minutes.
 *
 *   POST /v1/auth/mfa/confirm   body { code }
 *                               → 200 { user, tokens } — a new session whose
 *                               tokens carry amr ['pwd','otp']. The calling
 *                               session is revoked.
 *
 *   POST /v1/auth/mfa/verify    body { code } → 204. Stateless step-up
 *                               check; consumes the code (no replay). Not a
 *                               login path: login re-POSTs /v1/auth/login
 *                               with mfaCode.
 *
 *   POST /v1/auth/mfa/disable   body { code, currentPassword } → 204. Both
 *                               factors are required, so a stolen access
 *                               token alone cannot strip MFA. Every session
 *                               of the user is revoked.
 *
 *   POST /v1/auth/socket-ticket → 200 { ticket, expiresAt }. 60s JWT with
 *                               aud 'dankdash.socket' for the realtime
 *                               handshake.
 */
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { TokenPairSchema } from './tokens.dto.js';
import { UserSummarySchema } from './user-summary.dto.js';

const TOTP_CODE = /^\d{6}$/u;
// RFC 4648 base32 alphabet — uppercase letters + digits 2-7, optional padding.
const BASE32 = /^[A-Z2-7]+=*$/u;

const CurrentPassword = z.string().min(1).max(256);
const Code = z.string().regex(TOTP_CODE, { message: 'code must be exactly 6 digits' });

export const MfaSetupRequestSchema = z.object({ currentPassword: CurrentPassword }).strict();
export class MfaSetupRequestDto extends createZodDto(MfaSetupRequestSchema) {}

export const MfaSetupResponseSchema = z
  .object({
    secretBase32: z.string().regex(BASE32),
    otpauthUrl: z.string().url(),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type MfaSetupResponse = z.infer<typeof MfaSetupResponseSchema>;

export const MfaConfirmRequestSchema = z.object({ code: Code }).strict();
export class MfaConfirmRequestDto extends createZodDto(MfaConfirmRequestSchema) {}

export const MfaConfirmResponseSchema = z
  .object({ user: UserSummarySchema, tokens: TokenPairSchema })
  .strict();
export type MfaConfirmResponse = z.infer<typeof MfaConfirmResponseSchema>;

export const MfaVerifyRequestSchema = z.object({ code: Code }).strict();
export class MfaVerifyRequestDto extends createZodDto(MfaVerifyRequestSchema) {}

export const MfaDisableRequestSchema = z
  .object({ code: Code, currentPassword: CurrentPassword })
  .strict();
export class MfaDisableRequestDto extends createZodDto(MfaDisableRequestSchema) {}

export const SocketTicketResponseSchema = z
  .object({
    ticket: z.string().min(1),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type SocketTicketResponse = z.infer<typeof SocketTicketResponseSchema>;
