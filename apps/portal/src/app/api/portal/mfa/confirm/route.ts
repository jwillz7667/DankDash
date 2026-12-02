/**
 * `POST /api/portal/mfa/confirm` — final step of portal MFA enrollment
 * (C-5): activates the secret and swaps the new `amr: ['pwd','otp']`
 * session into the portal cookie. See `lib/auth/mfa-enrollment.ts`.
 */
import { buildSessionApiClient } from '../../../../../lib/api/server-client.js';
import { handleMfaConfirm } from '../../../../../lib/auth/mfa-enrollment.js';
import { applySessionUpdate } from '../../../../../lib/auth/session-update.js';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleMfaConfirm(request, {
    buildContext: () => buildSessionApiClient('mfa-enrollment'),
    updateSession: applySessionUpdate,
  });
}
