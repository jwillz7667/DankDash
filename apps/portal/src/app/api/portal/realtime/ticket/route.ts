/**
 * `POST /api/portal/realtime/ticket` — mints a short-lived Socket.io
 * handshake ticket for the signed-in vendor (H-18). See
 * `lib/realtime/socket-ticket-handler.ts`.
 */
import { buildServerApiClient } from '../../../../../lib/api/server-client.js';
import { handleSocketTicketRequest } from '../../../../../lib/realtime/socket-ticket-handler.js';

export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  return handleSocketTicketRequest(request, { buildContext: buildServerApiClient });
}
