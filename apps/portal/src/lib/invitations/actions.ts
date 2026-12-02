'use server';

/**
 * Server action behind the "Accept invitation" screen (C-6). Input is
 * validated with Zod inside `acceptInvitation`; the API is called with the
 * session's own access token, never anything the browser supplies.
 */
import { buildSessionApiClient } from '../api/server-client.js';
import { applySessionUpdate } from '../auth/session-update.js';
import { acceptInvitation, type AcceptInvitationResult } from './accept.js';

export async function acceptInvitationAction(
  dispensaryId: unknown,
): Promise<AcceptInvitationResult> {
  return acceptInvitation(dispensaryId, {
    buildContext: () => buildSessionApiClient('invite-acceptance'),
    updateSession: applySessionUpdate,
  });
}
