/**
 * VendorContextGuard — second-layer guard for vendor-scoped routes.
 *
 *   1. Reads the `X-Dispensary-Id` header. Missing or non-UUID → 422
 *      (the request itself is malformed, distinct from 401/403).
 *   2. Requires an ACTIVE and ACCEPTED staff membership of that dispensary
 *      (`removedAt IS NULL`, `acceptedAt IS NOT NULL`). No membership → 403
 *      FORBIDDEN; a pending invite → 403 STAFF_INVITE_PENDING (the user must
 *      call POST /v1/me/dispensaries/:id/accept-invite first). Returning 404
 *      on the dispensary itself would leak existence; the user *did*
 *      authenticate, just not for this context.
 *   3. Requires the dispensary to be operating: `onboarding` or `active`
 *      and not soft-deleted. `paused` (admin suspension), `terminated` and
 *      deleted dispensaries → 403 DISPENSARY_UNAVAILABLE.
 *   4. Authorizes the route's `@Roles(...)` against the PER-DISPENSARY
 *      `staffRole` (M-1), not the global JWT role: a user who is `owner` at
 *      A and `budtender` at B is a budtender at B. Platform `admin` /
 *      `superadmin` principals keep their listed privileges. Done here, not
 *      only in RolesGuard, so the check holds whatever order the guards are
 *      declared in. RolesGuard defers to this decision once the context is
 *      attached.
 *   5. MFA: a `manager` / `owner` staff role requires a token whose amr
 *      includes `otp` (H-15), even if the user's global role is a lower one.
 *   6. Attaches a typed VendorContext for `@CurrentDispensary()`.
 *
 * Runs after JwtAuthGuard (global). Every vendor controller declares
 * `@UseGuards(VendorContextGuard, RolesGuard)` (asserted by
 * vendor-guard-order.test.ts).
 */
import { DispensariesRepository, DispensaryStaffRepository } from '@dankdash/db';
import { AuthError, ForbiddenError, ValidationError } from '@dankdash/types';
import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { hasSecondFactor } from '../../auth/auth-methods.js';
import { MfaEnrollmentRequiredError, VendorAccessError } from '../../auth/auth.errors.js';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator.js';
import { PLATFORM_ROLES, PRIVILEGED_STAFF_ROLES } from '../../staff/staff-roles.js';
import { VENDOR_CONTEXT_REQUEST_KEY, type VendorContext } from './vendor-context.types.js';
import type { UserRoleDto } from '../../auth/dto/user-summary.dto.js';
import type { AuthenticatedUser } from '../../auth/guards/auth-types.js';
import type { FastifyRequest } from 'fastify';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DISPENSARY_HEADER = 'x-dispensary-id';
const OPERATING_STATUSES: ReadonlySet<string> = new Set(['onboarding', 'active']);

interface RequestWithUserAndContext extends FastifyRequest {
  user?: AuthenticatedUser;
  [VENDOR_CONTEXT_REQUEST_KEY]?: VendorContext;
}

/**
 * True when a principal acting through `ctx` satisfies `required`: the
 * per-dispensary staff role is listed, or the global role is a platform
 * role (admin / superadmin) that is listed. Shared with RolesGuard.
 */
export function vendorRoleAllowed(
  required: readonly UserRoleDto[],
  ctx: VendorContext,
  globalRole: UserRoleDto,
): boolean {
  if (required.includes(ctx.staffRole)) return true;
  return PLATFORM_ROLES.has(globalRole) && required.includes(globalRole);
}

@Injectable()
export class VendorContextGuard implements CanActivate {
  constructor(
    private readonly staff: DispensaryStaffRepository,
    private readonly dispensaries: DispensariesRepository,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithUserAndContext>();

    const user = req.user;
    if (user === undefined) {
      // VendorContextGuard runs after the global JwtAuthGuard, so a missing
      // user here means the route was incorrectly marked @Public yet still
      // applied this guard. That's a controller-coding mistake; fail loud.
      throw new AuthError(
        'UNAUTHENTICATED',
        'vendor route reached without an authenticated principal',
      );
    }

    const headerValue = req.headers[DISPENSARY_HEADER];
    if (typeof headerValue !== 'string' || headerValue.length === 0) {
      throw new ValidationError('Missing required header X-Dispensary-Id', {
        header: 'X-Dispensary-Id',
      });
    }
    if (!UUID_REGEX.test(headerValue)) {
      throw new ValidationError('X-Dispensary-Id must be a UUID', {
        header: 'X-Dispensary-Id',
      });
    }

    const membership = await this.staff.findByDispensaryAndUser(headerValue, user.userId);
    if (membership?.removedAt !== null) {
      throw new ForbiddenError(
        'Authenticated user is not an active staff member of the requested dispensary',
        { dispensaryId: headerValue },
      );
    }
    if (membership.acceptedAt === null) {
      throw new VendorAccessError(
        'STAFF_INVITE_PENDING',
        'Accept the staff invitation before acting for this dispensary',
        { dispensaryId: headerValue },
      );
    }

    const access = await this.dispensaries.findAccessState(headerValue);
    if (access?.deletedAt !== null || !OPERATING_STATUSES.has(access.status)) {
      throw new VendorAccessError(
        'DISPENSARY_UNAVAILABLE',
        'This dispensary is suspended or closed',
        { dispensaryId: headerValue },
      );
    }

    const ctx: VendorContext = {
      dispensaryId: membership.dispensaryId,
      userId: user.userId,
      staffRole: membership.role,
      staffMemberId: membership.id,
    };

    const required = this.reflector.getAllAndOverride<readonly UserRoleDto[] | undefined>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (
      required !== undefined &&
      required.length > 0 &&
      !vendorRoleAllowed(required, ctx, user.role)
    ) {
      throw new VendorAccessError(
        'STAFF_ROLE_FORBIDDEN',
        `staff role '${ctx.staffRole}' is not permitted on this route`,
        { dispensaryId: headerValue },
      );
    }

    if (PRIVILEGED_STAFF_ROLES.has(ctx.staffRole) && !hasSecondFactor(user.amr)) {
      throw new MfaEnrollmentRequiredError();
    }

    req[VENDOR_CONTEXT_REQUEST_KEY] = ctx;
    return true;
  }
}
