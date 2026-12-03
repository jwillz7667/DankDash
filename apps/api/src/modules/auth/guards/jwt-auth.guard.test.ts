/**
 * Unit tests for JwtAuthGuard.
 *
 *   1. @Public route — short-circuits with no header read.
 *   2. Missing/malformed Authorization header — AuthError UNAUTHENTICATED.
 *   3. Token verifies but carries an unknown role — AuthError TOKEN_INVALID.
 *   4. Session revoked — AuthError TOKEN_REVOKED (M-6).
 *   5. Privileged role without `otp` in amr — 403 MFA_ENROLLMENT_REQUIRED
 *      unless the route is @AllowWithoutMfa (H-15).
 *   6. Clean verify — attaches the principal to req.user.
 *
 * The JwtService and revocation check are faked; the crypto path is covered
 * by jwt.service.test.ts and the revocation cache by its own suite.
 */
import { AuthError } from '@dankdash/types';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC_KEY } from '../../../common/decorators/public.decorator.js';
import { MfaEnrollmentRequiredError } from '../auth.errors.js';
import { ALLOW_WITHOUT_MFA_KEY } from '../decorators/allow-without-mfa.decorator.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import type { AuthenticatedUser } from './auth-types.js';
import type { AccessTokenClaims, JwtService } from '../jwt/jwt.service.js';
import type { ExecutionContext } from '@nestjs/common';

interface FakeRequest {
  readonly headers: Record<string, string | undefined>;
  user?: AuthenticatedUser;
}

class FakeProtectedController {
  readonly kind = 'fake-protected' as const;
}

function makeContext(
  req: FakeRequest,
  opts: { isPublic?: boolean; allowWithoutMfa?: boolean } = {},
): ExecutionContext {
  const handler = (): void => undefined;
  if (opts.isPublic === true) Reflect.defineMetadata(IS_PUBLIC_KEY, true, handler);
  if (opts.allowWithoutMfa === true) Reflect.defineMetadata(ALLOW_WITHOUT_MFA_KEY, true, handler);
  return {
    getHandler: (): unknown => handler,
    getClass: (): unknown => FakeProtectedController,
    switchToHttp: (): unknown => ({
      getRequest: (): FakeRequest => req,
      getResponse: (): unknown => ({}),
      getNext: (): unknown => ({}),
    }),
    switchToRpc: (): unknown => ({}),
    switchToWs: (): unknown => ({}),
    getArgs: (): readonly unknown[] => [],
    getArgByIndex: (): unknown => undefined,
    getType: (): string => 'http',
  } as unknown as ExecutionContext;
}

class FakeJwtService {
  nextClaims: AccessTokenClaims = {
    sub: '01935f3d-0000-7000-8000-000000000001',
    sid: '01935f3d-0000-7000-8000-000000000099',
    role: 'customer',
    amr: ['pwd'],
    iss: 'dankdash',
    aud: 'dankdash.app',
    iat: 1_700_000_000,
    exp: 1_700_000_900,
    kid: 'test-kid',
  };
  nextError: AuthError | null = null;
  readonly calls: string[] = [];

  verifyAccessToken = (token: string): AccessTokenClaims => {
    this.calls.push(token);
    if (this.nextError !== null) throw this.nextError;
    return this.nextClaims;
  };
}

class FakeRevocation {
  revoked = new Set<string>();
  readonly calls: Array<[string, string]> = [];
  isRevoked = (sid: string, userId: string): Promise<boolean> => {
    this.calls.push([sid, userId]);
    return Promise.resolve(this.revoked.has(sid));
  };
}

const bearer = (v = 'good.jwt.value'): FakeRequest => ({
  headers: { authorization: `Bearer ${v}` },
});

describe('JwtAuthGuard', () => {
  const build = (): { guard: JwtAuthGuard; jwt: FakeJwtService; revocation: FakeRevocation } => {
    const jwt = new FakeJwtService();
    const revocation = new FakeRevocation();
    const guard = new JwtAuthGuard(new Reflector(), jwt as unknown as JwtService, revocation);
    return { guard, jwt, revocation };
  };

  it('short-circuits when the route is @Public', async () => {
    const { guard, jwt } = build();
    const req: FakeRequest = { headers: {} };
    await expect(guard.canActivate(makeContext(req, { isPublic: true }))).resolves.toBe(true);
    expect(jwt.calls).toHaveLength(0);
  });

  it.each([{}, { authorization: 'Basic Zm9vOmJhcg==' }, { authorization: 'Bearer    ' }])(
    'throws UNAUTHENTICATED for header %o',
    async (headers) => {
      const { guard } = build();
      await expect(guard.canActivate(makeContext({ headers }))).rejects.toMatchObject({
        code: 'UNAUTHENTICATED',
      });
    },
  );

  it('throws TOKEN_INVALID for an unknown role without echoing it', async () => {
    const { guard, jwt } = build();
    jwt.nextClaims = { ...jwt.nextClaims, role: 'sysop' };
    const err = await guard.canActivate(makeContext(bearer())).catch((e: unknown) => e);
    expect((err as AuthError).code).toBe('TOKEN_INVALID');
    expect((err as AuthError).details).toEqual({});
  });

  it('re-raises AuthError verbatim when JwtService rejects the token', async () => {
    const { guard, jwt } = build();
    jwt.nextError = new AuthError('TOKEN_EXPIRED', 'access token has expired');
    await expect(guard.canActivate(makeContext(bearer()))).rejects.toMatchObject({
      code: 'TOKEN_EXPIRED',
    });
  });

  it('rejects a token whose session was revoked (M-6)', async () => {
    const { guard, jwt, revocation } = build();
    revocation.revoked.add(jwt.nextClaims.sid);
    await expect(guard.canActivate(makeContext(bearer()))).rejects.toMatchObject({
      code: 'TOKEN_REVOKED',
    });
    expect(revocation.calls).toEqual([[jwt.nextClaims.sid, jwt.nextClaims.sub]]);
  });

  it.each(['manager', 'owner', 'admin', 'superadmin'])(
    'blocks privileged %s without otp with MFA_ENROLLMENT_REQUIRED (H-15)',
    async (role) => {
      const { guard, jwt } = build();
      jwt.nextClaims = { ...jwt.nextClaims, role, amr: ['pwd'] };
      const err = await guard.canActivate(makeContext(bearer())).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MfaEnrollmentRequiredError);
      expect((err as MfaEnrollmentRequiredError).statusCode).toBe(403);
      expect((err as MfaEnrollmentRequiredError).code).toBe('MFA_ENROLLMENT_REQUIRED');
    },
  );

  it('lets a privileged principal without otp reach an @AllowWithoutMfa route', async () => {
    const { guard, jwt } = build();
    jwt.nextClaims = { ...jwt.nextClaims, role: 'owner', amr: ['pwd'] };
    const req = bearer();
    await expect(guard.canActivate(makeContext(req, { allowWithoutMfa: true }))).resolves.toBe(
      true,
    );
    expect(req.user?.role).toBe('owner');
  });

  it('lets privileged principals with otp and non-privileged roles through', async () => {
    const { guard, jwt } = build();
    jwt.nextClaims = { ...jwt.nextClaims, role: 'admin', amr: ['pwd', 'otp'] };
    await expect(guard.canActivate(makeContext(bearer()))).resolves.toBe(true);
    for (const role of ['customer', 'budtender', 'driver']) {
      jwt.nextClaims = { ...jwt.nextClaims, role, amr: ['pwd'] };
      await expect(guard.canActivate(makeContext(bearer()))).resolves.toBe(true);
    }
  });

  it('attaches the principal (with amr and token exp) on a clean verify', async () => {
    const { guard, jwt } = build();
    const req = bearer('happy.jwt.value');
    await expect(guard.canActivate(makeContext(req))).resolves.toBe(true);
    expect(req.user).toEqual({
      userId: jwt.nextClaims.sub,
      sessionId: jwt.nextClaims.sid,
      role: jwt.nextClaims.role,
      amr: ['pwd'],
      tokenExpiresAt: jwt.nextClaims.exp,
    });
    expect(jwt.calls).toEqual(['happy.jwt.value']);
  });
});
