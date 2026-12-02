/**
 * `POST /api/portal/mfa/setup` — first step of portal MFA enrollment
 * (C-5). See `lib/auth/mfa-enrollment.ts`.
 */
import { buildSessionApiClient } from '../../../../../lib/api/server-client.js';
import { handleMfaSetup } from '../../../../../lib/auth/mfa-enrollment.js';
import { applySessionUpdate } from '../../../../../lib/auth/session-update.js';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleMfaSetup(request, {
    buildContext: () => buildSessionApiClient('mfa-enrollment'),
    updateSession: applySessionUpdate,
  });
}
