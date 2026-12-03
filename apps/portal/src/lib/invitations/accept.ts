/**
 * Staff invite acceptance (C-6, contracts doc "Staff provisioning").
 *
 * `POST /v1/me/dispensaries/:dispensaryId/accept-invite` sets `acceptedAt`
 * and may promote the caller's global role (customer → staff role, or a
 * lower vendor tier → the invited one). The access token's `role` claim is
 * then stale, so after accepting we force a session reload: the jwt
 * callback rotates the refresh token (the API re-reads the role on
 * refresh), re-reads `/v1/me` and the memberships, and recomputes
 * `mfaRequired` / the active dispensary. A promotion to manager or owner
 * therefore lands the user on MFA enrollment next, as the API requires.
 *
 * Framework-free (dependencies injected) so it is unit-testable; the
 * server action in `actions.ts` wires the real session helpers.
 */
import { z } from 'zod';
import { ApiError } from '../api/client.js';
import { type ServerApiContext } from '../api/server-client.js';
import { type PortalSessionUpdate } from '../auth/config.js';
import { type UpdatedSessionFlags } from '../auth/session-update.js';
import { createLogger } from '../log.js';

const log = createLogger('invitations');

export const DispensaryIdSchema = z.string().uuid();

export type AcceptInvitationResult =
  | { readonly ok: true; readonly next: '/two-factor' | '/dashboard' | '/invitations' }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface AcceptInvitationDeps {
  readonly buildContext: () => Promise<ServerApiContext | null>;
  readonly updateSession: (update: PortalSessionUpdate) => Promise<UpdatedSessionFlags | null>;
}

export async function acceptInvitation(
  rawDispensaryId: unknown,
  deps: AcceptInvitationDeps,
): Promise<AcceptInvitationResult> {
  const parsed = DispensaryIdSchema.safeParse(rawDispensaryId);
  if (!parsed.success) {
    return { ok: false, code: 'VALIDATION_FAILED', message: 'Unknown invitation.' };
  }
  const ctx = await deps.buildContext();
  if (ctx === null) {
    return { ok: false, code: 'UNAUTHENTICATED', message: 'Your session ended. Sign in again.' };
  }
  try {
    await ctx.client.acceptInvite(parsed.data);
  } catch (error) {
    if (error instanceof ApiError) {
      log.warn('invite acceptance refused', { status: error.status, code: error.code });
      return {
        ok: false,
        code: error.code,
        message:
          error.status === 404
            ? 'This invitation is no longer pending.'
            : 'We couldn’t accept this invitation. Please try again.',
      };
    }
    log.error('invite acceptance failed', { error });
    return {
      ok: false,
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'We couldn’t accept this invitation. Please try again.',
    };
  }

  const updated = await deps.updateSession({ kind: 'reload' });
  if (updated === null) {
    log.error('invite accepted but the portal session could not be reloaded', {
      userId: ctx.user.id,
      dispensaryId: parsed.data,
    });
    return {
      ok: false,
      code: 'SESSION_UPDATE_FAILED',
      message: 'Invitation accepted. Please sign in again to continue.',
    };
  }
  if (updated.mfaRequired) return { ok: true, next: '/two-factor' };
  if (updated.inviteAcceptanceRequired) return { ok: true, next: '/invitations' };
  return { ok: true, next: '/dashboard' };
}
