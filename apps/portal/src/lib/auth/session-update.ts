/**
 * Server-only wrapper around Auth.js `unstable_update` for the portal's
 * `portalUpdate` requests (see the jwt `update` trigger in `config.ts`).
 * Usable from route handlers and server actions (the only contexts that
 * may write cookies). Returns the resulting session flags, or null when
 * the update could not be applied.
 */
import { type Session } from 'next-auth';
import { unstable_update } from '../../auth.js';
import { createLogger } from '../log.js';
import { type PortalSessionUpdate } from './config.js';

const log = createLogger('session-update');

export interface UpdatedSessionFlags {
  readonly mfaRequired: boolean;
  readonly inviteAcceptanceRequired: boolean;
  readonly dispensaryId: string | null;
}

export async function applySessionUpdate(
  update: PortalSessionUpdate,
): Promise<UpdatedSessionFlags | null> {
  try {
    // `portalUpdate` is not part of the Session shape; the jwt callback
    // reads it from the update payload and validates it with Zod.
    const payload = { portalUpdate: update } as unknown as Partial<Session>;
    const session = await unstable_update(payload);
    if (session === null) return null;
    if (session.error !== undefined) return null;
    return {
      mfaRequired: session.mfaRequired,
      inviteAcceptanceRequired: session.inviteAcceptanceRequired,
      dispensaryId: session.dispensaryId,
    };
  } catch (error) {
    log.error('portal session update failed', { kind: update.kind, error });
    return null;
  }
}
