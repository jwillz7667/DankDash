/**
 * Browser-side fetch of a Socket.io handshake ticket (H-18).
 *
 * Calls the portal's own `/api/portal/realtime/ticket` route (same origin,
 * session cookie attached by the browser); the route exchanges the
 * server-held access token for a 60-second ticket. Never cached: the
 * realtime client calls this on every (re)connect.
 */
import { DomainError, type ErrorDetails } from '@dankdash/types';
import { z } from 'zod';

export const SOCKET_TICKET_PATH = '/api/portal/realtime/ticket';

export class RealtimeTicketError extends DomainError {
  public readonly code = 'REALTIME_TICKET_UNAVAILABLE';
  public readonly statusCode: number;

  constructor(statusCode: number, details: ErrorDetails = {}, cause?: unknown) {
    super(`realtime ticket request failed (${String(statusCode)})`, details, cause);
    this.statusCode = statusCode;
  }
}

/**
 * 401/403 from the ticket route mean the session is gone or not allowed a
 * vendor feed; retrying cannot help until the user signs in again.
 */
export function isFatalTicketError(error: unknown): boolean {
  return (
    error instanceof RealtimeTicketError && (error.statusCode === 401 || error.statusCode === 403)
  );
}

const TicketResponseSchema = z.object({ ticket: z.string().min(1) });

export async function fetchSocketTicket(fetchImpl: typeof fetch = fetch): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(SOCKET_TICKET_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    throw new RealtimeTicketError(0, {}, error);
  }
  if (!response.ok) {
    throw new RealtimeTicketError(response.status);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new RealtimeTicketError(502, { reason: 'ticket response is not JSON' }, error);
  }
  const parsed = TicketResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new RealtimeTicketError(502, { reason: 'malformed ticket response' });
  }
  return parsed.data.ticket;
}
