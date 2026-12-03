/**
 * Unit tests for VendorContextGuard (M-1, H-15).
 *
 *   - Request shape: no principal → 401; missing / non-UUID header → 422.
 *   - Membership: none or removed → 403 FORBIDDEN; pending invite → 403
 *     STAFF_INVITE_PENDING.
 *   - Dispensary: paused / terminated / deleted / missing → 403
 *     DISPENSARY_UNAVAILABLE; onboarding and active pass.
 *   - Authorization uses the PER-DISPENSARY staff role against @Roles; the
 *     global role only matters for platform admins.
 *   - manager / owner staff roles require amr `otp`.
 *   - Happy path attaches the VendorContext.
 */
import { AuthError, ForbiddenError, ValidationError } from '@dankdash/types';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { MfaEnrollmentRequiredError, VendorAccessError } from '../../auth/auth.errors.js';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator.js';
import { VendorContextGuard } from './vendor-context.guard.js';
import { VENDOR_CONTEXT_REQUEST_KEY, type VendorContext } from './vendor-context.types.js';
import type { UserRoleDto } from '../../auth/dto/user-summary.dto.js';
import type { AuthenticatedUser } from '../../auth/guards/auth-types.js';
import type {
  DispensariesRepository,
  Dispensary,
  DispensaryStaffMember,
  DispensaryStaffRepository,
} from '@dankdash/db';
import type { ExecutionContext } from '@nestjs/common';

const USER_ID = '01935f3d-0000-7000-8000-000000000001';
const DISPENSARY_ID = '01935f3d-0000-7000-8000-000000000010';
const STAFF_ID = '01935f3d-0000-7000-8000-000000000050';

interface FakeRequest {
  readonly headers: Record<string, string | undefined>;
  user?: AuthenticatedUser;
  [VENDOR_CONTEXT_REQUEST_KEY]?: VendorContext;
}

class FakeVendorController {
  readonly kind = 'fake-vendor' as const;
}

function makeContext(req: FakeRequest, roles?: readonly UserRoleDto[]): ExecutionContext {
  const handler = (): void => undefined;
  if (roles !== undefined) Reflect.defineMetadata(ROLES_KEY, roles, handler);
  return {
    switchToHttp: (): unknown => ({
      getRequest: (): FakeRequest => req,
      getResponse: (): unknown => ({}),
      getNext: (): unknown => ({}),
    }),
    switchToRpc: (): unknown => ({}),
    switchToWs: (): unknown => ({}),
    getHandler: (): unknown => handler,
    getClass: (): unknown => FakeVendorController,
    getArgs: (): readonly unknown[] => [],
    getArgByIndex: (): unknown => undefined,
    getType: (): string => 'http',
  } as unknown as ExecutionContext;
}

function user(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    userId: USER_ID,
    sessionId: '01935f3d-0000-7000-8000-000000000099',
    role: 'manager',
    amr: ['pwd', 'otp'],
    ...overrides,
  };
}

function membership(overrides: Partial<DispensaryStaffMember> = {}): DispensaryStaffMember {
  return {
    id: STAFF_ID,
    dispensaryId: DISPENSARY_ID,
    userId: USER_ID,
    role: 'manager',
    permissions: {},
    invitedAt: new Date('2026-01-01T00:00:00.000Z'),
    invitedBy: null,
    acceptedAt: new Date('2026-01-02T00:00:00.000Z'),
    removedAt: null,
    ...overrides,
  };
}

function build(): {
  guard: VendorContextGuard;
  staff: { next: DispensaryStaffMember | null };
  disp: { next: { status: Dispensary['status']; deletedAt: Date | null } | null };
} {
  const staff = { next: membership() as DispensaryStaffMember | null };
  const disp = {
    next: { status: 'active', deletedAt: null } as {
      status: Dispensary['status'];
      deletedAt: Date | null;
    } | null,
  };
  const guard = new VendorContextGuard(
    {
      findByDispensaryAndUser: () => Promise.resolve(staff.next),
    } as unknown as DispensaryStaffRepository,
    { findAccessState: () => Promise.resolve(disp.next) } as unknown as DispensariesRepository,
    new Reflector(),
  );
  return { guard, staff, disp };
}

const req = (u: AuthenticatedUser = user()): FakeRequest => ({
  headers: { 'x-dispensary-id': DISPENSARY_ID },
  user: u,
});

describe('VendorContextGuard', () => {
  it('401s without a principal and 422s on a missing / malformed header', async () => {
    const { guard } = build();
    await expect(
      guard.canActivate(makeContext({ headers: { 'x-dispensary-id': DISPENSARY_ID } })),
    ).rejects.toBeInstanceOf(AuthError);
    await expect(
      guard.canActivate(makeContext({ headers: {}, user: user() })),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      guard.canActivate(makeContext({ headers: { 'x-dispensary-id': 'nope' }, user: user() })),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('403s without an active membership', async () => {
    const { guard, staff } = build();
    staff.next = null;
    await expect(guard.canActivate(makeContext(req()))).rejects.toBeInstanceOf(ForbiddenError);
    staff.next = membership({ removedAt: new Date() });
    await expect(guard.canActivate(makeContext(req()))).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('refuses a pending invite until it is accepted', async () => {
    const { guard, staff } = build();
    staff.next = membership({ acceptedAt: null });
    await expect(guard.canActivate(makeContext(req()))).rejects.toMatchObject({
      code: 'STAFF_INVITE_PENDING',
      statusCode: 403,
    });
  });

  it.each(['paused', 'terminated'] as const)('refuses a %s dispensary', async (status) => {
    const { guard, disp } = build();
    disp.next = { status, deletedAt: null };
    await expect(guard.canActivate(makeContext(req()))).rejects.toMatchObject({
      code: 'DISPENSARY_UNAVAILABLE',
    });
  });

  it('refuses a deleted or missing dispensary and allows onboarding', async () => {
    const { guard, disp } = build();
    disp.next = { status: 'active', deletedAt: new Date() };
    await expect(guard.canActivate(makeContext(req()))).rejects.toBeInstanceOf(VendorAccessError);
    disp.next = null;
    await expect(guard.canActivate(makeContext(req()))).rejects.toBeInstanceOf(VendorAccessError);
    disp.next = { status: 'onboarding', deletedAt: null };
    await expect(guard.canActivate(makeContext(req()))).resolves.toBe(true);
  });

  it('authorizes on the per-dispensary staff role, not the global role (M-1)', async () => {
    const { guard, staff } = build();
    // Global owner who is only a budtender here cannot reach a manager+ route.
    staff.next = membership({ role: 'budtender' });
    await expect(
      guard.canActivate(
        makeContext(req(user({ role: 'owner' })), ['manager', 'owner', 'admin', 'superadmin']),
      ),
    ).rejects.toMatchObject({ code: 'STAFF_ROLE_FORBIDDEN' });
    // Global budtender who is a manager here can.
    staff.next = membership({ role: 'manager' });
    await expect(
      guard.canActivate(makeContext(req(user({ role: 'budtender' })), ['manager', 'owner'])),
    ).resolves.toBe(true);
  });

  it('keeps listed platform-admin privileges inside a vendor context', async () => {
    const { guard, staff } = build();
    staff.next = membership({ role: 'budtender' });
    await expect(
      guard.canActivate(makeContext(req(user({ role: 'admin' })), ['manager', 'admin'])),
    ).resolves.toBe(true);
  });

  it('requires otp for manager / owner staff roles even with a lower global role', async () => {
    const { guard, staff } = build();
    staff.next = membership({ role: 'owner' });
    await expect(
      guard.canActivate(makeContext(req(user({ role: 'budtender', amr: ['pwd'] })))),
    ).rejects.toBeInstanceOf(MfaEnrollmentRequiredError);
    staff.next = membership({ role: 'budtender' });
    await expect(
      guard.canActivate(makeContext(req(user({ role: 'budtender', amr: ['pwd'] })))),
    ).resolves.toBe(true);
  });

  it('attaches the VendorContext on success (uppercase UUID header accepted)', async () => {
    const { guard } = build();
    const r: FakeRequest = {
      headers: { 'x-dispensary-id': DISPENSARY_ID.toUpperCase() },
      user: user(),
    };
    await expect(guard.canActivate(makeContext(r, ['manager']))).resolves.toBe(true);
    expect(r[VENDOR_CONTEXT_REQUEST_KEY]).toEqual({
      dispensaryId: DISPENSARY_ID,
      userId: USER_ID,
      staffRole: 'manager',
      staffMemberId: STAFF_ID,
    });
  });
});
