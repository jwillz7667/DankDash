/**
 * Vendor staff service (Phase 15.4; audit 2026-12-02 C-6, M-1, M-29, L-6,
 * L-14).
 *
 *   list(ctx)                — full roster (active + removed). Pending invitees
 *                              show only the email the inviter typed: name,
 *                              MFA state and last login stay hidden until they
 *                              accept (L-6).
 *   invite(ctx, body)        — invite an existing user by email. The response is
 *                              the SAME 202 `{ status: 'invited', email, role }`
 *                              whether or not the email belongs to an account,
 *                              is deleted, or is already on staff, so the
 *                              endpoint is not an account-existence oracle
 *                              (L-6). The invitee accepts via
 *                              POST /v1/me/dispensaries/:id/accept-invite.
 *   patchRole(ctx, id, body) — change the role on a staff row. Raising an
 *                              ACCEPTED member to a higher vendor tier also
 *                              raises their global role in the same
 *                              transaction (H-15, C-6), so the login MFA
 *                              requirement and the realtime privileged-role
 *                              gate follow the new staff role.
 *   remove(ctx, id)          — soft-remove (set removed_at = now) and evict the
 *                              member's live vendor sockets (M-6).
 *
 * Invariants enforced on top of the controller's staff-role gate (the
 * VendorContextGuard authorizes on the per-dispensary role, M-1):
 *
 *   1. The caller cannot mutate themselves.
 *   2. Assigning `owner` is owner-only, and only an owner may change or
 *      remove another owner's row (a manager must not be able to demote or
 *      evict the owners above them).
 *   3. The dispensary keeps at least one ACCEPTED owner. Checked inside one
 *      transaction under row locks (DispensaryStaffRepository.
 *      mutateWithOwnerGuard), so two concurrent demotions cannot both pass
 *      (L-14). The owner-only rule of (2) is re-checked there against the
 *      locked row, so a manager's change racing an owner's promotion of the
 *      same member to `owner` is refused rather than applied to an owner.
 *
 * Re-invite of a previously removed member UPDATEs the existing row
 * (DispensaryStaffRepository.reinvite): the (dispensary_id, user_id) pair is
 * unique, so an INSERT always failed (M-29).
 *
 * Cross-tenant access (PATCH/DELETE against a staff row that belongs to
 * another dispensary) surfaces as 404.
 */
import {
  DispensaryStaffRepository,
  UsersRepository,
  type DispensaryStaffMember,
  type StaffRole,
  type StaffWithUserRow,
  type User,
} from '@dankdash/db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@dankdash/types';
import { Injectable, Logger } from '@nestjs/common';
import { promotableFrom } from '../staff-roles.js';
import type {
  InviteStaffRequest,
  InviteStaffResponse,
  PatchStaffRequest,
  VendorStaffListResponse,
  VendorStaffMember,
  VendorStaffResponse,
} from './dto/index.js';
import type { VendorContext } from '../../listings/vendor/vendor-context.types.js';

export interface StaffRepos {
  readonly staff: DispensaryStaffRepository;
  readonly users: UsersRepository;
}

/** Pre-bound repos accessor — production closes over the pooled DB token,
 *  tests return an in-memory bundle. */
export type StaffRepoFactory = () => StaffRepos;

/**
 * Runs `fn` inside one database transaction with repos bound to it.
 * Production wraps `db.transaction`; tests run `fn` against the fakes.
 */
export type StaffTransaction = <T>(fn: (repos: StaffRepos) => Promise<T>) => Promise<T>;

/**
 * Stand-in user id for the membership lookup on unknown / ineligible invite
 * emails, so those requests do the same reads as a real account (L-6). The
 * nil UUID is never a user id (ids are UUIDv7).
 */
const SENTINEL_USER_ID = '00000000-0000-0000-0000-000000000000';

/** Receives staff removals so realtime can drop the member's sockets. */
export interface StaffEvents {
  staffRemoved(dispensaryId: string, userId: string): Promise<void>;
}

@Injectable()
export class VendorStaffService {
  private readonly logger = new Logger(VendorStaffService.name);

  constructor(
    private readonly repoFor: StaffRepoFactory,
    private readonly events: StaffEvents,
    private readonly transaction: StaffTransaction,
  ) {}

  async list(ctx: VendorContext): Promise<VendorStaffListResponse> {
    const { staff } = this.repoFor();
    const rows = await staff.listWithUserForDispensary(ctx.dispensaryId);
    return { staff: rows.map(toMember) };
  }

  async invite(ctx: VendorContext, body: InviteStaffRequest): Promise<InviteStaffResponse> {
    this.assertCanAssignRole(ctx, body.role);
    const uniform: InviteStaffResponse = { status: 'invited', email: body.email, role: body.role };

    const { staff, users } = this.repoFor();
    const user = await users.findByEmail(body.email);
    if (user?.id === ctx.userId) {
      throw new ValidationError('Cannot invite yourself', {});
    }
    const eligible =
      user !== null &&
      user.deletedAt === null &&
      user.status !== 'banned' &&
      user.status !== 'suspended';
    // Same reads either way (L-6): an ineligible email is looked up against a
    // sentinel id so the response time does not reveal account existence
    // through a skipped query. The residual difference (the INSERT/UPDATE
    // for a real account) is recorded in the remediation contracts doc.
    const existing = await staff.findByDispensaryAndUser(
      ctx.dispensaryId,
      eligible ? user.id : SENTINEL_USER_ID,
    );
    // Unknown, deleted, banned or suspended: same answer, nothing written.
    if (!eligible) return uniform;

    if (existing === null) {
      await staff.invite({
        dispensaryId: ctx.dispensaryId,
        userId: user.id,
        role: body.role,
        invitedBy: ctx.userId,
      });
      return uniform;
    }
    if (existing.removedAt !== null) {
      await staff.reinvite(existing.id, {
        role: body.role,
        invitedBy: ctx.userId,
        invitedAt: new Date(),
      });
      return uniform;
    }
    // Already active or pending: no change; the roster shows the state.
    return uniform;
  }

  async patchRole(
    ctx: VendorContext,
    id: string,
    body: PatchStaffRequest,
  ): Promise<VendorStaffResponse> {
    this.assertCanAssignRole(ctx, body.role);

    const { staff, users } = this.repoFor();
    const target = await this.requireTarget(staff, ctx, id);
    if (target.userId === ctx.userId) {
      throw new ValidationError('Cannot change your own role', { staffId: id });
    }
    this.assertCanManageTarget(ctx, target);

    const member =
      target.role === body.role
        ? target
        : await this.transaction(async (tx) => {
            const changed = this.unwrap(
              await tx.staff.mutateWithOwnerGuard(
                ctx.dispensaryId,
                id,
                { kind: 'role', role: body.role },
                { staffRole: ctx.staffRole },
              ),
              id,
              'demote',
            );
            // An accepted member raised to a higher vendor tier gets the
            // matching global role, atomically with the staff change, so the
            // login MFA requirement and the realtime privileged gate follow
            // it (H-15, C-6). Pending invites are promoted on accept.
            // promoteRole never lowers and never touches driver / admin.
            if (changed.acceptedAt !== null) {
              await tx.users.promoteRole(
                changed.userId,
                changed.role,
                promotableFrom(changed.role),
              );
            }
            return changed;
          });
    const user = await users.findById(member.userId);
    if (user === null) throw new NotFoundError('User', member.userId);
    return this.hydrate(member, user);
  }

  async remove(ctx: VendorContext, id: string): Promise<void> {
    const { staff } = this.repoFor();
    const target = await this.requireTarget(staff, ctx, id);
    if (target.userId === ctx.userId) {
      throw new ValidationError('Cannot remove yourself', { staffId: id });
    }
    this.assertCanManageTarget(ctx, target);
    this.unwrap(
      await staff.mutateWithOwnerGuard(
        ctx.dispensaryId,
        id,
        { kind: 'remove', at: new Date() },
        { staffRole: ctx.staffRole },
      ),
      id,
      'remove',
    );
    try {
      await this.events.staffRemoved(ctx.dispensaryId, target.userId);
    } catch (err) {
      // The removal is committed and every HTTP request re-checks
      // membership; a missed eviction only delays the socket drop until the
      // member's access token expires. Log it rather than fail the call.
      this.logger.error(
        `staff removal committed but realtime eviction failed for staff ${id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async requireTarget(
    staff: DispensaryStaffRepository,
    ctx: VendorContext,
    id: string,
  ): Promise<DispensaryStaffMember> {
    const target = await staff.findById(id);
    if (target?.dispensaryId !== ctx.dispensaryId || target.removedAt !== null) {
      throw new NotFoundError('StaffMember', id);
    }
    return target;
  }

  private unwrap(
    result: Awaited<ReturnType<DispensaryStaffRepository['mutateWithOwnerGuard']>>,
    id: string,
    verb: 'demote' | 'remove',
  ): DispensaryStaffMember {
    if (result.status === 'not_found') throw new NotFoundError('StaffMember', id);
    if (result.status === 'forbidden') {
      // The target became an owner after the pre-lock check (L-14).
      throw new ForbiddenError('Only an owner can change or remove an owner');
    }
    if (result.status === 'last_owner') {
      throw new ConflictError('STAFF_LAST_OWNER', `Cannot ${verb} the last remaining owner`, {
        staffId: id,
      });
    }
    return result.member;
  }

  /** Granting `owner` requires an owner at this dispensary. */
  private assertCanAssignRole(ctx: VendorContext, role: StaffRole): void {
    if (role !== 'owner') return;
    if (ctx.staffRole === 'owner') return;
    throw new ForbiddenError('Only an owner can assign the owner role');
  }

  /** Only an owner may change or remove another owner's membership. */
  private assertCanManageTarget(ctx: VendorContext, target: DispensaryStaffMember): void {
    if (target.role !== 'owner') return;
    if (ctx.staffRole === 'owner') return;
    throw new ForbiddenError('Only an owner can change or remove an owner');
  }

  private hydrate(member: DispensaryStaffMember, user: User): VendorStaffResponse {
    return toMember({
      id: member.id,
      dispensaryId: member.dispensaryId,
      userId: member.userId,
      role: member.role,
      invitedAt: member.invitedAt,
      invitedBy: member.invitedBy,
      acceptedAt: member.acceptedAt,
      removedAt: member.removedAt,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      mfaEnabled: user.mfaEnabled,
      lastLoginAt: user.lastLoginAt,
    });
  }
}

/**
 * Wire projection. Until the invitee accepts, only the email (which the
 * inviter typed) is shown: name, MFA state and last login are account
 * details the invitee has not agreed to share with this dispensary.
 */
function toMember(row: StaffWithUserRow): VendorStaffMember {
  const accepted = row.acceptedAt !== null;
  return {
    id: row.id,
    userId: row.userId,
    role: row.role,
    email: row.email,
    firstName: accepted ? row.firstName : null,
    lastName: accepted ? row.lastName : null,
    mfaEnabled: accepted ? row.mfaEnabled : false,
    lastLoginAt: accepted && row.lastLoginAt !== null ? row.lastLoginAt.toISOString() : null,
    invitedAt: row.invitedAt.toISOString(),
    acceptedAt: row.acceptedAt === null ? null : row.acceptedAt.toISOString(),
    removedAt: row.removedAt === null ? null : row.removedAt.toISOString(),
  };
}
