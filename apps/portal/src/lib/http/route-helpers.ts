/**
 * Shared helpers for the portal's own route handlers (`/api/portal/*`).
 *
 *   - `jsonError` renders the API's error envelope shape so browser code
 *     handles portal-route and API errors the same way.
 *   - `isSameOriginRequest` is a CSRF guard for state-changing handlers.
 *     The session cookie is SameSite=Lax (not sent on cross-site POSTs by
 *     modern browsers), but the handlers also mint credentials (socket
 *     tickets) or change account security (MFA), so they additionally
 *     require the browser's `Origin` / `Sec-Fetch-Site` to say the call
 *     came from the portal itself.
 *   - `apiErrorResponse` relays an `ApiError` without leaking anything the
 *     API did not already put in its envelope.
 */
import type { ApiError } from '../api/client.js';

export interface ErrorBody {
  readonly error: { readonly code: string; readonly message: string; readonly details: object };
}

export function jsonError(status: number, code: string, message: string): Response {
  const body: ErrorBody = { error: { code, message, details: {} } };
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function isSameOriginRequest(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') return false;
  const origin = request.headers.get('origin');
  if (origin === null) {
    // Browsers always send Origin on POST/PUT/PATCH/DELETE fetches; a
    // missing header on a state-changing call is not a portal page.
    return false;
  }
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  if (host === null || !URL.canParse(origin)) return false;
  return new URL(origin).host === host;
}

export function apiErrorResponse(error: ApiError): Response {
  return Response.json(
    error.envelope ?? { error: { code: error.code, message: error.message, details: {} } },
    { status: error.status, headers: { 'Cache-Control': 'no-store' } },
  );
}
