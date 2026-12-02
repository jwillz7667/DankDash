import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client.js';
import { type ServerApiContext } from '../api/server-client.js';
import { type StaffRole, type UserRole } from '../api/types.js';
import {
  ActionInputInvalidError,
  MANAGER_STAFF_ROLES,
  parseActionInput,
  StaffRoleForbiddenError,
  vendorActionClient,
} from './guard.js';
import {
  CreateMenuItemInputSchema,
  IdSchema,
  InviteStaffInputSchema,
  PatchVendorListingInputSchema,
  PatchVendorSettingsInputSchema,
  ReturnUrlSchema,
} from './schemas.js';

class NoContext extends Error {}

function ctx(staffRole: StaffRole, role: UserRole = 'budtender'): ServerApiContext {
  return {
    client: new ApiClient({ baseUrl: 'https://api.test', accessToken: 'a' }),
    user: { id: 'u-1', email: 'x@y.test', role },
    dispensary: { id: 'd-1', name: 'North Loop', staffRole },
  };
}

describe('vendorActionClient (L-8 RBAC)', () => {
  it('refuses a budtender on a manager-gated action', async () => {
    await expect(
      vendorActionClient({
        staffRoles: MANAGER_STAFF_ROLES,
        noContextError: () => new NoContext(),
        buildContext: async () => ctx('budtender'),
      }),
    ).rejects.toBeInstanceOf(StaffRoleForbiddenError);
  });

  it('admits managers and owners, and platform admins as the API does', async () => {
    for (const c of [ctx('manager'), ctx('owner'), ctx('budtender', 'admin')]) {
      await expect(
        vendorActionClient({
          staffRoles: MANAGER_STAFF_ROLES,
          noContextError: () => new NoContext(),
          buildContext: async () => c,
        }),
      ).resolves.toBeInstanceOf(ApiClient);
    }
  });

  it('lets any staff role through when the action is not role-gated', async () => {
    await expect(
      vendorActionClient({
        noContextError: () => new NoContext(),
        buildContext: async () => ctx('budtender'),
      }),
    ).resolves.toBeInstanceOf(ApiClient);
  });

  it('throws the module error without a usable session or dispensary', async () => {
    await expect(
      vendorActionClient({ noContextError: () => new NoContext(), buildContext: async () => null }),
    ).rejects.toBeInstanceOf(NoContext);
  });
});

describe('parseActionInput (L-8 Zod)', () => {
  it('returns parsed data on success', () => {
    const id = '01935f3d-0000-7000-8000-0000000000d1';
    expect(parseActionInput(IdSchema, id, 'id')).toBe(id);
  });

  it.each([
    ['a path-traversal id', IdSchema, '../../admin'],
    [
      'a smuggled dispensaryId on a listing patch',
      PatchVendorListingInputSchema,
      { dispensaryId: 'x' },
    ],
    ['a negative price', PatchVendorListingInputSchema, { priceCents: -1 }],
    ['a float price', PatchVendorListingInputSchema, { priceCents: 10.5 }],
    ['an owner invite with a bad email', InviteStaffInputSchema, { email: 'nope', role: 'owner' }],
    ['an unknown staff role', InviteStaffInputSchema, { email: 'a@b.test', role: 'admin' }],
    ['a javascript: return URL', ReturnUrlSchema, 'javascript:alert(1)'],
    ['a status flip in settings', PatchVendorSettingsInputSchema, { status: 'active' }],
    [
      'a weight sent as a JS number',
      CreateMenuItemInputSchema,
      {
        product: {
          categoryId: '01935f3d-0000-7000-8000-0000000000c1',
          brand: 'B',
          name: 'N',
          productType: 'flower',
          thcMgPerUnit: 20,
        },
        listing: { sku: 'S', priceCents: 100 },
      },
    ],
  ])('rejects %s', (_label, schema, value) => {
    expect(() => parseActionInput(schema as typeof IdSchema, value, 'input')).toThrow(
      ActionInputInvalidError,
    );
  });

  it('accepts a well-formed menu item with decimal-string weights', () => {
    const input = {
      product: {
        categoryId: '01935f3d-0000-7000-8000-0000000000c1',
        brand: 'North Star',
        name: 'Pineapple Express',
        productType: 'flower',
        thcMgPerUnit: '220.5',
        weightGramsPerUnit: '3.5',
      },
      listing: { sku: 'NS-PE-35', priceCents: 4500, quantityAvailable: 12 },
    };
    expect(parseActionInput(CreateMenuItemInputSchema, input, 'input')).toEqual(input);
  });
});

describe('server actions wire the guard', () => {
  it('staff actions refuse a budtender before calling the API', async () => {
    vi.resetModules();
    const fetchSpy = vi.fn();
    vi.doMock('../api/server-client.js', () => ({
      buildServerApiClient: async () => ({
        ...ctx('budtender'),
        client: new ApiClient({
          baseUrl: 'https://api.test',
          accessToken: 'a',
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      }),
    }));
    const { inviteVendorStaffAction } = await import('../staff/actions.js');
    await expect(
      inviteVendorStaffAction({ email: 'new@x.test', role: 'manager' }),
    ).rejects.toMatchObject({ code: 'STAFF_ROLE_FORBIDDEN', statusCode: 403 });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.doUnmock('../api/server-client.js');
  });

  it('order actions validate the order id before calling the API', async () => {
    vi.resetModules();
    const fetchSpy = vi.fn();
    vi.doMock('../api/server-client.js', () => ({
      buildServerApiClient: async () => ({
        ...ctx('budtender'),
        client: new ApiClient({
          baseUrl: 'https://api.test',
          accessToken: 'a',
          fetchImpl: fetchSpy as unknown as typeof fetch,
        }),
      }),
    }));
    const { acceptVendorOrderAction } = await import('../orders/actions.js');
    const guardModule = await import('./guard.js');
    await expect(acceptVendorOrderAction('../../v1/admin')).rejects.toBeInstanceOf(
      guardModule.ActionInputInvalidError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.doUnmock('../api/server-client.js');
  });
});
