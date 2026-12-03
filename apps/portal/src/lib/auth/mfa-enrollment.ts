/**
 * Server half of portal MFA enrollment (C-5, contracts doc "Auth and MFA").
 *
 *   1. `POST /api/portal/mfa/setup` `{ currentPassword }` → proxies
 *      `POST /v1/auth/mfa/setup`. The API generates the TOTP secret and
 *      keeps it as a pending secret for 10 minutes; the response carries
 *      `otpauthUrl` + `secretBase32` + `expiresAt`, which the browser
 *      renders as a QR code and a manual-entry key.
 *   2. `POST /api/portal/mfa/confirm` `{ code }` → proxies
 *      `POST /v1/auth/mfa/confirm`. The API activates the secret, revokes
 *      the calling (password-only) session and returns a new token pair
 *      with `amr: ['pwd','otp']`. The handler then swaps those tokens into
 *      the portal session through `unstable_update({ portalUpdate: adopt })`;
 *      the jwt callback verifies them with `/v1/me` before adopting and
 *      clears `mfaRequired` from the API's answer, not from the browser.
 *
 * Both handlers only serve a session that still owes enrollment
 * (`'mfa-enrollment'` gate) and require a same-origin browser request.
 * Framework-free (dependencies injected) for unit tests.
 */
import { z } from 'zod';
import { ApiError } from '../api/client.js';
import { type ServerApiContext } from '../api/server-client.js';
import { apiErrorResponse, isSameOriginRequest, jsonError } from '../http/route-helpers.js';
import { createLogger } from '../log.js';
import { type PortalSessionUpdate } from './config.js';

const log = createLogger('mfa-enrollment');

export const MfaSetupBodySchema = z
  .object({ currentPassword: z.string().min(1).max(256) })
  .strict();
export const MfaConfirmBodySchema = z
  .object({ code: z.string().regex(/^\d{6}$/u, 'code must be 6 digits') })
  .strict();

export interface MfaEnrollmentDeps {
  readonly buildContext: () => Promise<ServerApiContext | null>;
  /**
   * Applies a `portalUpdate` to the session cookie (Auth.js
   * `unstable_update`) and reports whether MFA is still outstanding
   * afterwards. `null` means the session could not be updated.
   */
  readonly updateSession: (
    update: PortalSessionUpdate,
  ) => Promise<{ readonly mfaRequired: boolean } | null>;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return (await request.json()) as unknown;
  } catch (error) {
    log.warn('MFA request body is not JSON', { error });
    return undefined;
  }
}

async function guard(
  request: Request,
  deps: MfaEnrollmentDeps,
): Promise<{ ctx: ServerApiContext; body: unknown } | Response> {
  if (!isSameOriginRequest(request)) {
    return jsonError(403, 'CROSS_ORIGIN_FORBIDDEN', 'cross-origin request refused');
  }
  const ctx = await deps.buildContext();
  if (ctx === null) {
    return jsonError(401, 'UNAUTHENTICATED', 'sign in to enroll in two-factor authentication');
  }
  return { ctx, body: await readJson(request) };
}

function relay(error: unknown, step: 'setup' | 'confirm'): Response {
  if (error instanceof ApiError) {
    log.warn('MFA enrollment step refused by the API', {
      step,
      status: error.status,
      code: error.code,
    });
    return apiErrorResponse(error);
  }
  log.error('MFA enrollment step failed', { step, error });
  return jsonError(502, 'UPSTREAM_UNAVAILABLE', 'two-factor service unavailable, try again');
}

export async function handleMfaSetup(request: Request, deps: MfaEnrollmentDeps): Promise<Response> {
  const guarded = await guard(request, deps);
  if (guarded instanceof Response) return guarded;
  const parsed = MfaSetupBodySchema.safeParse(guarded.body);
  if (!parsed.success) {
    return jsonError(400, 'VALIDATION_FAILED', 'current password is required');
  }
  try {
    const setup = await guarded.ctx.client.mfaSetup(parsed.data.currentPassword);
    return Response.json(
      {
        otpauthUrl: setup.otpauthUrl,
        secretBase32: setup.secretBase32,
        expiresAt: setup.expiresAt,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return relay(error, 'setup');
  }
}

export async function handleMfaConfirm(
  request: Request,
  deps: MfaEnrollmentDeps,
): Promise<Response> {
  const guarded = await guard(request, deps);
  if (guarded instanceof Response) return guarded;
  const parsed = MfaConfirmBodySchema.safeParse(guarded.body);
  if (!parsed.success) {
    return jsonError(400, 'VALIDATION_FAILED', 'enter the 6-digit code from your authenticator');
  }
  let tokens;
  try {
    ({ tokens } = await guarded.ctx.client.mfaConfirm(parsed.data.code));
  } catch (error) {
    return relay(error, 'confirm');
  }
  const updated = await deps.updateSession({
    kind: 'adopt',
    tokens: {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
    },
  });
  if (updated === null || updated.mfaRequired) {
    // Enrollment succeeded at the API (and revoked the old session) but the
    // portal could not adopt the new session. Signing in again with the
    // new code works; say so rather than pretending success.
    log.error('MFA enrolled but the portal session could not be updated', {
      userId: guarded.ctx.user.id,
    });
    return jsonError(
      409,
      'SESSION_UPDATE_FAILED',
      'Two-factor is on. Please sign in again with your authenticator code.',
    );
  }
  return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
