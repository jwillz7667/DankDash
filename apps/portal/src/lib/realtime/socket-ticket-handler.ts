/**
 * Server half of the realtime handshake (H-18, contracts doc "Auth and
 * MFA" → socket tickets).
 *
 * The browser never holds an API access token. When the realtime client
 * (re)connects it POSTs to `/api/portal/realtime/ticket`; this handler
 * decodes the session server-side and exchanges it for a 60-second socket
 * ticket via `POST /v1/auth/socket-ticket`. The ticket only authenticates
 * a Socket.io handshake (`aud: 'dankdash.socket'`), so a script that steals
 * one gets a minute of read access to the realtime feed, not the API.
 *
 * Framework-free (takes the context builder as an argument) so it can be
 * unit-tested without Next's request scope.
 */
import { ApiError } from '../api/client.js';
import { type ServerApiContext } from '../api/server-client.js';
import { apiErrorResponse, isSameOriginRequest, jsonError } from '../http/route-helpers.js';
import { createLogger } from '../log.js';

const log = createLogger('socket-ticket');

export interface SocketTicketHandlerDeps {
  readonly buildContext: () => Promise<ServerApiContext | null>;
}

export async function handleSocketTicketRequest(
  request: Request,
  deps: SocketTicketHandlerDeps,
): Promise<Response> {
  if (!isSameOriginRequest(request)) {
    return jsonError(403, 'CROSS_ORIGIN_FORBIDDEN', 'cross-origin request refused');
  }
  const ctx = await deps.buildContext();
  if (ctx === null) {
    return jsonError(401, 'UNAUTHENTICATED', 'sign in required');
  }
  if (ctx.dispensary === null) {
    return jsonError(403, 'NO_DISPENSARY_CONTEXT', 'no active dispensary on this session');
  }
  try {
    const { ticket, expiresAt } = await ctx.client.socketTicket();
    return Response.json({ ticket, expiresAt }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof ApiError) {
      log.warn('socket ticket refused by the API', { status: error.status, code: error.code });
      return apiErrorResponse(error);
    }
    log.error('socket ticket request failed', { error });
    return jsonError(502, 'UPSTREAM_UNAVAILABLE', 'realtime ticket unavailable');
  }
}
