/**
 * VendorStaffService unit tests.
 *
 * The service composes DispensaryStaffRepository + UsersRepository and
 * enforces its invariants on top of the controller's staff-role gate:
 * caller cannot mutate self, only owners confer ownership or touch owners,
 * the last accepted owner survives (repo-level, L-14), invites answer
 * uniformly (L-6) and re-invites update the removed row (M-29).
 *
 * Fakes implement only the methods this service calls — typed against the
 * real interfaces via `as unknown as`. The factory pattern in the service
 * makes this clean: `(_db) => ({ staff, users })` returns the fakes
 * without any container wiring.
 */
import {
  type DispensaryStaffMember,
  type DispensaryStaffRepository,
  type GuardedStaffMutation,
  type GuardedStaffMutationActor,
  type GuardedStaffMutationResult,
  type StaffWithUserRow,
  type User,
  type UsersRepository,
} from '@dankdash/db';
import { ForbiddenError, NotFoundError, ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { VendorStaffService } from './vendor-staff.service.js';
import type { VendorContext } from '../../listings/vendor/vendor-context.types.js';

const DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000d1';
const OWNER_USER_ID = '01935f3d-0000-7000-8000-0000000000a1';
const OWNER_STAFF_ID = '01935f3d-0000-7000-8000-0000000000a2';
const MANAGER_USER_ID = '01935f3d-0000-7000-8000-0000000000a3';
const MANAGER_STAFF_ID = '01935f3d-0000-7000-8000-0000000000a4';
const BUDTENDER_USER_ID = '01935f3d-0000-7000-8000-0000000000a5';
const BUDTENDER_STAFF_ID = '01935f3d-0000-7000-8000-0000000000a6';
const INVITEE_USER_ID = '01935f3d-0000-7000-8000-0000000000a7';
const OTHER_DISPENSARY_ID = '01935f3d-0000-7000-8000-0000000000d2';

const OWNER_CTX: VendorContext = {
  dispensaryId: DISPENSARY_ID,
  userId: OWNER_USER_ID,
  staffRole: 'owner',
  staffMemberId: OWNER_STAFF_ID,
};

const MANAGER_CTX: VendorContext = {
  dispensaryId: DISPENSARY_ID,
  userId: MANAGER_USER_ID,
  staffRole: 'manager',
  staffMemberId: MANAGER_STAFF_ID,
};

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: INVITEE_USER_ID,
    email: 'invitee@example.com',
    phone: null,
    passwordHash: 'hash',
    role: 'customer',
    status: 'active',
    firstName: 'Sam',
    lastName: 'Stone',
    dateOfBirth: null,
    kycVerifiedAt: null,
    kycProvider: null,
    kycProviderRef: null,
    mfaEnabled: false,
    mfaSecretEnc: null,
    mfaPendingSecretEnc: null,
    mfaPendingExpiresAt: null,
    mfaLastUsedStep: null,
    lastLoginAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

function makeMember(overrides: Partial<DispensaryStaffMember> = {}): DispensaryStaffMember {
  return {
    id: BUDTENDER_STAFF_ID,
    dispensaryId: DISPENSARY_ID,
    userId: BUDTENDER_USER_ID,
    role: 'budtender',
    permissions: {},
    invitedAt: new Date('2026-05-01T00:00:00.000Z'),
    invitedBy: OWNER_USER_ID,
    acceptedAt: new Date('2026-05-01T01:00:00.000Z'),
    removedAt: null,
    ...overrides,
  };
}

function makeRosterRow(overrides: Partial<StaffWithUserRow> = {}): StaffWithUserRow {
  return {
    id: BUDTENDER_STAFF_ID,
    dispensaryId: DISPENSARY_ID,
    userId: BUDTENDER_USER_ID,
    role: 'budtender',
    invitedAt: new Date('2026-05-01T00:00:00.000Z'),
    invitedBy: OWNER_USER_ID,
    acceptedAt: new Date('2026-05-01T01:00:00.000Z'),
    removedAt: null,
    email: 'bud@example.com',
    firstName: 'Bud',
    lastName: 'Tender',
    mfaEnabled: true,
    lastLoginAt: new Date('2026-05-19T12:00:00.000Z'),
    ...overrides,
  };
}

class FakeStaffRepository {
  public rosterByDispensary = new Map<string, readonly StaffWithUserRow[]>();
  public membersById = new Map<string, DispensaryStaffMember>();
  public membersByDispAndUser = new Map<string, DispensaryStaffMember>();
  public inviteCalls: unknown[] = [];
  public reinviteCalls: Array<{ id: string; role: string }> = [];
  public guarded: Array<{ id: string; kind: 'role' | 'remove' }> = [];
  public lookups: Array<{ dispensaryId: string; userId: string }> = [];
  /** Simulates a concurrent promotion to owner landing before the lock. */
  public promotedToOwnerBeforeLock = new Set<string>();
  /** Forces mutateWithOwnerGuard to answer `last_owner`. */
  public lastOwner = false;

  seed(member: DispensaryStaffMember): void {
    this.membersById.set(member.id, member);
    this.membersByDispAndUser.set(`${member.dispensaryId}:${member.userId}`, member);
  }

  listWithUserForDispensary = (dispensaryId: string): Promise<readonly StaffWithUserRow[]> =>
    Promise.resolve(this.rosterByDispensary.get(dispensaryId) ?? []);

  findById = (id: string): Promise<DispensaryStaffMember | null> =>
    Promise.resolve(this.membersById.get(id) ?? null);

  findByDispensaryAndUser = (
    dispensaryId: string,
    userId: string,
  ): Promise<DispensaryStaffMember | null> => {
    this.lookups.push({ dispensaryId, userId });
    return Promise.resolve(this.membersByDispAndUser.get(`${dispensaryId}:${userId}`) ?? null);
  };

  invite = (input: Record<string, unknown>): Promise<DispensaryStaffMember> => {
    this.inviteCalls.push(input);
    return Promise.resolve(makeMember());
  };

  reinvite = (
    id: string,
    input: { role: 'budtender' | 'manager' | 'owner' },
  ): Promise<DispensaryStaffMember | null> => {
    this.reinviteCalls.push({ id, role: input.role });
    return Promise.resolve(makeMember({ id, role: input.role, removedAt: null, acceptedAt: null }));
  };

  mutateWithOwnerGuard = (
    _dispensaryId: string,
    id: string,
    mutation: GuardedStaffMutation,
    actor: GuardedStaffMutationActor,
  ): Promise<GuardedStaffMutationResult> => {
    this.guarded.push({ id, kind: mutation.kind });
    const stored = this.membersById.get(id);
    if (stored === undefined) return Promise.resolve({ status: 'not_found' });
    const current = this.promotedToOwnerBeforeLock.has(id)
      ? { ...stored, role: 'owner' as const }
      : stored;
    if (current.role === 'owner' && actor.staffRole !== 'owner') {
      return Promise.resolve({ status: 'forbidden' });
    }
    if (this.lastOwner) return Promise.resolve({ status: 'last_owner' });
    const member =
      mutation.kind === 'role'
        ? { ...current, role: mutation.role }
        : { ...current, removedAt: mutation.at };
    this.membersById.set(id, member);
    return Promise.resolve({ status: 'ok', member });
  };
}

class FakeUsersRepository {
  public byId = new Map<string, User>();
  public byEmail = new Map<string, User>();

  findById = (id: string): Promise<User | null> => Promise.resolve(this.byId.get(id) ?? null);

  findByEmail = (email: string): Promise<User | null> =>
    Promise.resolve(this.byEmail.get(email) ?? null);

  public promoteCalls: Array<{ id: string; to: string; from: readonly string[] }> = [];
  promoteRole = (id: string, to: User['role'], from: readonly User['role'][]): Promise<null> => {
    this.promoteCalls.push({ id, to, from });
    return Promise.resolve(null);
  };

  seed(user: User): void {
    this.byId.set(user.id, user);
    this.byEmail.set(user.email, user);
  }
}

function makeService(): {
  service: VendorStaffService;
  staff: FakeStaffRepository;
  users: FakeUsersRepository;
  removed: Array<{ dispensaryId: string; userId: string }>;
  failEvents: { on: boolean };
  transactions: { count: number };
} {
  const staff = new FakeStaffRepository();
  const users = new FakeUsersRepository();
  const removed: Array<{ dispensaryId: string; userId: string }> = [];
  const failEvents = { on: false };
  const transactions = { count: 0 };
  const repos = {
    staff: staff as unknown as DispensaryStaffRepository,
    users: users as unknown as UsersRepository,
  };
  const service = new VendorStaffService(
    () => repos,
    {
      staffRemoved: (dispensaryId, userId) => {
        if (failEvents.on) return Promise.reject(new TypeError('redis down'));
        removed.push({ dispensaryId, userId });
        return Promise.resolve();
      },
    },
    (fn) => {
      transactions.count += 1;
      return fn(repos);
    },
  );
  return { service, staff, users, removed, failEvents, transactions };
}

describe('VendorStaffService.list', () => {
  it('maps dates and shows full details for accepted members', async () => {
    const { service, staff } = makeService();
    staff.rosterByDispensary.set(DISPENSARY_ID, [
      makeRosterRow({ role: 'owner', email: 'owner@example.com', mfaEnabled: true }),
    ]);
    const result = await service.list(OWNER_CTX);
    expect(result.staff[0]).toMatchObject({
      role: 'owner',
      email: 'owner@example.com',
      mfaEnabled: true,
      invitedAt: '2026-05-01T00:00:00.000Z',
      acceptedAt: '2026-05-01T01:00:00.000Z',
      lastLoginAt: '2026-05-19T12:00:00.000Z',
      removedAt: null,
    });
  });

  it('hides account details of pending invitees until they accept (L-6)', async () => {
    const { service, staff } = makeService();
    staff.rosterByDispensary.set(DISPENSARY_ID, [
      makeRosterRow({
        role: 'budtender',
        email: 'bud@example.com',
        firstName: 'Secret',
        lastName: 'Name',
        mfaEnabled: true,
        acceptedAt: null,
      }),
    ]);
    const [row] = (await service.list(OWNER_CTX)).staff;
    expect(row).toMatchObject({
      email: 'bud@example.com',
      firstName: null,
      lastName: null,
      mfaEnabled: false,
      lastLoginAt: null,
      acceptedAt: null,
    });
  });

  it('returns empty staff when no members exist', async () => {
    const { service } = makeService();
    expect((await service.list(OWNER_CTX)).staff).toEqual([]);
  });
});

describe('VendorStaffService.invite (L-6, M-29)', () => {
  const uniform = { status: 'invited', email: 'invitee@example.com', role: 'budtender' };

  it('creates a pending membership for an existing user', async () => {
    const { service, staff, users } = makeService();
    users.seed(makeUser({ id: INVITEE_USER_ID, email: 'invitee@example.com' }));
    const res = await service.invite(OWNER_CTX, {
      email: 'invitee@example.com',
      role: 'budtender',
    });
    expect(res).toEqual(uniform);
    expect(staff.inviteCalls).toEqual([
      {
        dispensaryId: DISPENSARY_ID,
        userId: INVITEE_USER_ID,
        role: 'budtender',
        invitedBy: OWNER_USER_ID,
      },
    ]);
  });

  it('answers identically for unknown, deleted, banned and already-member emails', async () => {
    const { service, staff, users } = makeService();
    users.seed(makeUser({ id: 'deleted', email: 'deleted@example.com', deletedAt: new Date() }));
    users.seed(makeUser({ id: 'banned', email: 'banned@example.com', status: 'banned' }));
    users.seed(makeUser({ id: INVITEE_USER_ID, email: 'member@example.com' }));
    staff.seed(makeMember({ id: 'm1', userId: INVITEE_USER_ID, removedAt: null }));
    for (const email of [
      'nobody@example.com',
      'deleted@example.com',
      'banned@example.com',
      'member@example.com',
    ]) {
      await expect(service.invite(OWNER_CTX, { email, role: 'budtender' })).resolves.toEqual({
        status: 'invited',
        email,
        role: 'budtender',
      });
    }
    expect(staff.inviteCalls).toHaveLength(0);
    expect(staff.reinviteCalls).toHaveLength(0);
    // Same reads for every email (L-6 timing): unknown, deleted and banned
    // accounts are looked up against a sentinel id instead of skipping it.
    expect(staff.lookups).toHaveLength(4);
    expect(staff.lookups.slice(0, 3).map((l) => l.userId)).toEqual([
      '00000000-0000-0000-0000-000000000000',
      '00000000-0000-0000-0000-000000000000',
      '00000000-0000-0000-0000-000000000000',
    ]);
  });

  it('re-invites a removed member by updating the existing row (M-29)', async () => {
    const { service, staff, users } = makeService();
    users.seed(makeUser({ id: INVITEE_USER_ID, email: 'invitee@example.com' }));
    staff.seed(makeMember({ id: 'old-row', userId: INVITEE_USER_ID, removedAt: new Date() }));
    await expect(
      service.invite(OWNER_CTX, { email: 'invitee@example.com', role: 'manager' }),
    ).resolves.toEqual({ status: 'invited', email: 'invitee@example.com', role: 'manager' });
    expect(staff.reinviteCalls).toEqual([{ id: 'old-row', role: 'manager' }]);
    expect(staff.inviteCalls).toHaveLength(0);
  });

  it('refuses self-invites and manager-issued owner invites', async () => {
    const { service, users } = makeService();
    users.seed(makeUser({ id: OWNER_USER_ID, email: 'owner@example.com' }));
    await expect(
      service.invite(OWNER_CTX, { email: 'owner@example.com', role: 'budtender' }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      service.invite(MANAGER_CTX, { email: 'anyone@example.com', role: 'owner' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('VendorStaffService.patchRole', () => {
  it('changes the role through the owner-guarded mutation', async () => {
    const { service, staff, users } = makeService();
    users.seed(makeUser({ id: BUDTENDER_USER_ID, email: 'bud@example.com' }));
    staff.seed(
      makeMember({ id: BUDTENDER_STAFF_ID, userId: BUDTENDER_USER_ID, role: 'budtender' }),
    );
    const res = await service.patchRole(OWNER_CTX, BUDTENDER_STAFF_ID, { role: 'manager' });
    expect(res.role).toBe('manager');
    expect(staff.guarded).toEqual([{ id: BUDTENDER_STAFF_ID, kind: 'role' }]);
  });

  it('raises the global role of an accepted member in the same transaction (H-15, C-6)', async () => {
    const { service, staff, users, transactions } = makeService();
    users.seed(makeUser({ id: BUDTENDER_USER_ID, email: 'bud@example.com', role: 'budtender' }));
    staff.seed(
      makeMember({ id: BUDTENDER_STAFF_ID, userId: BUDTENDER_USER_ID, role: 'budtender' }),
    );
    await service.patchRole(OWNER_CTX, BUDTENDER_STAFF_ID, { role: 'manager' });
    expect(transactions.count).toBe(1);
    expect(users.promoteCalls).toEqual([
      { id: BUDTENDER_USER_ID, to: 'manager', from: ['customer', 'budtender'] },
    ]);
  });

  it('does not touch the global role of a pending invitee (promoted on accept)', async () => {
    const { service, staff, users } = makeService();
    users.seed(makeUser({ id: BUDTENDER_USER_ID, email: 'bud@example.com' }));
    staff.seed(
      makeMember({
        id: BUDTENDER_STAFF_ID,
        userId: BUDTENDER_USER_ID,
        role: 'budtender',
        acceptedAt: null,
      }),
    );
    await service.patchRole(OWNER_CTX, BUDTENDER_STAFF_ID, { role: 'manager' });
    expect(users.promoteCalls).toEqual([]);
  });

  it('refuses a manager whose target became an owner after the pre-lock check (L-14)', async () => {
    const { service, staff, users } = makeService();
    users.seed(makeUser({ id: BUDTENDER_USER_ID, email: 'bud@example.com' }));
    staff.seed(
      makeMember({ id: BUDTENDER_STAFF_ID, userId: BUDTENDER_USER_ID, role: 'budtender' }),
    );
    staff.promotedToOwnerBeforeLock.add(BUDTENDER_STAFF_ID);
    await expect(
      service.patchRole(MANAGER_CTX, BUDTENDER_STAFF_ID, { role: 'manager' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.remove(MANAGER_CTX, BUDTENDER_STAFF_ID)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(users.promoteCalls).toEqual([]);
  });

  it('skips the write when the role is unchanged', async () => {
    const { service, staff, users } = makeService();
    users.seed(makeUser({ id: BUDTENDER_USER_ID, email: 'bud@example.com' }));
    staff.seed(
      makeMember({ id: BUDTENDER_STAFF_ID, userId: BUDTENDER_USER_ID, role: 'budtender' }),
    );
    await service.patchRole(OWNER_CTX, BUDTENDER_STAFF_ID, { role: 'budtender' });
    expect(staff.guarded).toHaveLength(0);
  });

  it('404s for missing, removed or other-dispensary rows', async () => {
    const { service, staff } = makeService();
    await expect(
      service.patchRole(OWNER_CTX, 'missing', { role: 'manager' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    staff.seed(makeMember({ id: 'other', dispensaryId: OTHER_DISPENSARY_ID }));
    await expect(service.patchRole(OWNER_CTX, 'other', { role: 'manager' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    staff.seed(makeMember({ id: 'gone', removedAt: new Date() }));
    await expect(service.patchRole(OWNER_CTX, 'gone', { role: 'manager' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('refuses self-changes, manager-issued owner grants and managers touching owners', async () => {
    const { service, staff } = makeService();
    staff.seed(makeMember({ id: OWNER_STAFF_ID, userId: OWNER_USER_ID, role: 'owner' }));
    staff.seed(makeMember({ id: 'owner-2', userId: 'u-owner-2', role: 'owner' }));
    await expect(
      service.patchRole(OWNER_CTX, OWNER_STAFF_ID, { role: 'manager' }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      service.patchRole(MANAGER_CTX, 'owner-2', { role: 'owner' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      service.patchRole(MANAGER_CTX, 'owner-2', { role: 'budtender' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('maps a last-owner refusal to 409 STAFF_LAST_OWNER (L-14)', async () => {
    const { service, staff } = makeService();
    staff.seed(makeMember({ id: 'owner-2', userId: 'u-owner-2', role: 'owner' }));
    staff.lastOwner = true;
    await expect(
      service.patchRole(OWNER_CTX, 'owner-2', { role: 'manager' }),
    ).rejects.toMatchObject({ code: 'STAFF_LAST_OWNER' });
  });
});

describe('VendorStaffService.remove', () => {
  it('removes through the owner guard and evicts realtime sockets', async () => {
    const { service, staff, removed } = makeService();
    staff.seed(
      makeMember({ id: BUDTENDER_STAFF_ID, userId: BUDTENDER_USER_ID, role: 'budtender' }),
    );
    await service.remove(OWNER_CTX, BUDTENDER_STAFF_ID);
    expect(staff.guarded).toEqual([{ id: BUDTENDER_STAFF_ID, kind: 'remove' }]);
    expect(removed).toEqual([{ dispensaryId: DISPENSARY_ID, userId: BUDTENDER_USER_ID }]);
  });

  it('still succeeds when the realtime eviction publish fails', async () => {
    const { service, staff, failEvents } = makeService();
    staff.seed(
      makeMember({ id: BUDTENDER_STAFF_ID, userId: BUDTENDER_USER_ID, role: 'budtender' }),
    );
    failEvents.on = true;
    await expect(service.remove(OWNER_CTX, BUDTENDER_STAFF_ID)).resolves.toBeUndefined();
  });

  it('refuses self-removal, managers removing owners, and the last owner', async () => {
    const { service, staff, removed } = makeService();
    staff.seed(makeMember({ id: MANAGER_STAFF_ID, userId: MANAGER_USER_ID, role: 'manager' }));
    staff.seed(makeMember({ id: 'owner-2', userId: 'u-owner-2', role: 'owner' }));
    await expect(service.remove(MANAGER_CTX, MANAGER_STAFF_ID)).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service.remove(MANAGER_CTX, 'owner-2')).rejects.toBeInstanceOf(ForbiddenError);
    staff.lastOwner = true;
    await expect(service.remove(OWNER_CTX, 'owner-2')).rejects.toMatchObject({
      code: 'STAFF_LAST_OWNER',
    });
    expect(removed).toHaveLength(0);
  });

  it('404s for rows of another dispensary', async () => {
    const { service, staff } = makeService();
    staff.seed(makeMember({ id: 'other', dispensaryId: OTHER_DISPENSARY_ID }));
    await expect(service.remove(OWNER_CTX, 'other')).rejects.toBeInstanceOf(NotFoundError);
  });
});
