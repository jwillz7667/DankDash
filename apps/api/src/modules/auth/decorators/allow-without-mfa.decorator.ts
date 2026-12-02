/**
 * @AllowWithoutMfa() — exempts a route from the privileged-role MFA gate in
 * JwtAuthGuard (H-15).
 *
 * The contracts doc pins the allowlist: POST /v1/auth/mfa/setup,
 * POST /v1/auth/mfa/confirm, POST /v1/auth/logout, POST /v1/auth/refresh
 * (public anyway), GET /v1/me, GET /v1/me/dispensaries. Do not add this to
 * any other route without updating that document.
 */
import { SetMetadata } from '@nestjs/common';

export const ALLOW_WITHOUT_MFA_KEY = 'dankdash:allow-without-mfa';

export const AllowWithoutMfa = (): MethodDecorator & ClassDecorator =>
  SetMetadata(ALLOW_WITHOUT_MFA_KEY, true);
