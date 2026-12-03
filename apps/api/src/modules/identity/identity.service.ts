/**
 * Identity orchestration.
 *
 * Owns the user-facing identity flows:
 *
 *   getMe(userId)           — returns the projected MeResponse (kycVerified,
 *                              mfaEnabled, lastLoginAt). Throws NotFoundError
 *                              if the user has been deleted between
 *                              authentication and this call.
 *
 *   updateMe(userId, patch) — narrow self-service profile update. The DTO
 *                              already forbids email/phone/DOB; this service
 *                              just persists the validated patch.
 *
 *   startKyc(userId)        — calls PersonaService.createInquiry and persists
 *                              the inquiry id on users.kyc_provider_ref so the
 *                              webhook can correlate back. Refused (409) once
 *                              the user is already verified: every call opens
 *                              a paid Persona inquiry (L-7; the route is also
 *                              rate limited).
 *
 *   applyKycOutcome(outcome) — invoked by the webhook controller after
 *                              PersonaService.handleWebhook returns. On
 *                              `kyc.completed` one conditional UPDATE stamps
 *                              kyc_verified_at + provider + the Persona DOB and
 *                              moves pending_kyc → active, only if the inquiry
 *                              id matches users.kyc_provider_ref. It never
 *                              reactivates a suspended / banned account (L-4).
 *                              Failures and expirations do not mutate the user.
 *
 *   acceptInvite(userId, dispensaryId) — accepts the caller's own pending
 *                              staff invite and raises their global role to the
 *                              accepted staff role when that is higher (C-6).
 *                              Both writes commit in one transaction.
 */
import {
  DispensariesRepository,
  DispensaryStaffRepository,
  UsersRepository,
  type Dispensary,
  type DispensaryStaffMember,
} from '@dankdash/db';
import { ConflictError, NotFoundError } from '@dankdash/types';
import { Injectable, Logger } from '@nestjs/common';
import { promotableFrom } from '../staff/staff-roles.js';
import { PersonaService, type WebhookOutcome } from './persona/persona.service.js';
import type {
  AcceptInviteResponse,
  DispensaryMembership,
  DispensaryMembershipsResponse,
  KycStartResponse,
  MeResponse,
  UpdateMeRequestDto,
} from './dto/index.js';

const PROVIDER_NAME = 'persona';

/** Dispensary statuses whose staff may see and act on them (M-1). */
const OPERATING_DISPENSARY_STATUSES: ReadonlySet<Dispensary['status']> = new Set([
  'onboarding',
  'active',
]);

/** Repos bound to one transaction for invite acceptance (C-6). */
export interface AcceptInviteTxRepos {
  readonly staff: Pick<DispensaryStaffRepository, 'acceptInvite'>;
  readonly users: Pick<UsersRepository, 'promoteRole'>;
}

/** Runs `fn` in one database transaction (production: `db.transaction`). */
export type AcceptInviteTransaction = <T>(
  fn: (repos: AcceptInviteTxRepos) => Promise<T>,
) => Promise<T>;

@Injectable()
export class IdentityService {
  private readonly logger = new Logger(IdentityService.name);

  constructor(
    private readonly users: UsersRepository,
    private readonly persona: PersonaService,
    private readonly dispensaryStaff: DispensaryStaffRepository,
    private readonly dispensaries: DispensariesRepository,
    private readonly transaction: AcceptInviteTransaction,
  ) {}

  async getMe(userId: string): Promise<MeResponse> {
    const user = await this.users.findById(userId);
    if (user?.deletedAt !== null) {
      throw new NotFoundError('User', userId);
    }
    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
      status: user.status,
      kycVerified: user.kycVerifiedAt !== null,
      kycVerifiedAt: user.kycVerifiedAt?.toISOString() ?? null,
      mfaEnabled: user.mfaEnabled,
      lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
      createdAt: user.createdAt.toISOString(),
    };
  }

  async updateMe(userId: string, patch: UpdateMeRequestDto): Promise<MeResponse> {
    const updated = await this.users.update(userId, {
      ...(patch.firstName !== undefined ? { firstName: patch.firstName } : {}),
      ...(patch.lastName !== undefined ? { lastName: patch.lastName } : {}),
    });
    if (updated === null) {
      throw new NotFoundError('User', userId);
    }
    return this.getMe(userId);
  }

  /**
   * Active staff memberships for the authenticated user, projected to
   * the wire shape the portal needs to thread `X-Dispensary-Id`.
   *
   * Returns rows where `dispensary_staff.removed_at IS NULL`; an
   * invited-but-unaccepted membership is included (acceptedAt is null
   * on the wire) so the portal can render a pending-invite affordance
   * without a second roundtrip. The DispensaryStaffRepository already
   * filters by `removedAt IS NULL`, so this method only does the
   * dispensary lookup + projection.
   *
   * The dispensary fetch is parallelised per row — for a single-store
   * staff member that is one DB call, for a five-store owner it is
   * five concurrent calls. We deliberately do not push this into a
   * SQL join inside the staff repo: the staff repo is the only
   * `dispensary_staff` accessor and the dispensaries projection
   * (geo columns) is repo-owned. Keeping the joinery here means a
   * future addition to either repo does not silently widen this API
   * surface.
   *
   * Soft-deleted, paused and terminated dispensaries are filtered out (the
   * same set VendorContextGuard refuses). `onboarding` stays visible: the
   * owner of a freshly provisioned dispensary has to reach it to finish
   * setup and invite staff (C-6). Pending invites ARE included, with
   * `acceptedAt: null`, so the portal can offer "Accept invitation".
   */
  async listDispensaries(userId: string): Promise<DispensaryMembershipsResponse> {
    const memberships = await this.dispensaryStaff.listActiveForUser(userId);
    if (memberships.length === 0) return { memberships: [] };

    const dispensaryRows = await Promise.all(
      memberships.map((m) => this.dispensaries.findById(m.dispensaryId)),
    );

    const projected: DispensaryMembership[] = [];
    for (let i = 0; i < memberships.length; i += 1) {
      const membership = memberships[i];
      const dispensary = dispensaryRows[i];
      if (membership === undefined || dispensary === null || dispensary === undefined) continue;
      if (dispensary.deletedAt !== null) continue;
      if (!OPERATING_DISPENSARY_STATUSES.has(dispensary.status)) continue;
      projected.push(projectMembership(membership, dispensary));
    }

    // Oldest-joined first so a multi-store owner sees their primary
    // store at the top of the picker, with newer acquisitions trailing.
    projected.sort((a, b) => Date.parse(a.joinedAt) - Date.parse(b.joinedAt));
    return { memberships: projected };
  }

  /**
   * Accepts the caller's own pending invite (contracts doc: POST
   * /v1/me/dispensaries/:dispensaryId/accept-invite). 404 when there is no
   * pending invite for this user at that dispensary (never accepted twice,
   * never a removed row). The global role is raised to the staff role when
   * it is a lower vendor tier (customer < budtender < manager < owner);
   * it is never lowered and admin / superadmin / driver are left alone.
   */
  async acceptInvite(userId: string, dispensaryId: string): Promise<AcceptInviteResponse> {
    const access = await this.dispensaries.findAccessState(dispensaryId);
    if (access?.deletedAt !== null || !OPERATING_DISPENSARY_STATUSES.has(access.status)) {
      throw new NotFoundError('StaffInvite', dispensaryId);
    }
    // Accept + promotion in one transaction: an accepted member whose global
    // role was never raised would skip the login MFA requirement and the
    // realtime privileged-role gate (C-6, H-15).
    const accepted = await this.transaction(async (tx) => {
      const row = await tx.staff.acceptInvite(dispensaryId, userId, new Date());
      if (row?.acceptedAt == null) {
        throw new NotFoundError('StaffInvite', dispensaryId);
      }
      await tx.users.promoteRole(userId, row.role, promotableFrom(row.role));
      return { ...row, acceptedAt: row.acceptedAt };
    });
    return {
      dispensaryId: accepted.dispensaryId,
      staffRole: accepted.role,
      acceptedAt: accepted.acceptedAt.toISOString(),
    };
  }

  async startKyc(userId: string): Promise<KycStartResponse> {
    const user = await this.users.findById(userId);
    if (user?.deletedAt !== null) {
      throw new NotFoundError('User', userId);
    }
    if (user.kycVerifiedAt !== null) {
      throw new ConflictError('KYC_ALREADY_VERIFIED', 'identity verification is already complete');
    }
    const inquiry = await this.persona.createInquiry(userId);
    await this.users.update(userId, {
      kycProvider: PROVIDER_NAME,
      kycProviderRef: inquiry.inquiryId,
    });
    return { inquiryId: inquiry.inquiryId, inquiryUrl: inquiry.hostedFlowUrl };
  }

  async applyKycOutcome(outcome: WebhookOutcome): Promise<void> {
    if (outcome.type === 'kyc.completed') {
      // One statement: verification stamp + Persona-verified DOB + the
      // pending_kyc → active move, conditional on the inquiry being the one
      // this user started (L-4). The DOB column's CHECK (> 1900-01-01) holds
      // because Persona's value has already passed our age gate.
      const updated = await this.users.markKycVerified(outcome.userId, {
        provider: PROVIDER_NAME,
        providerRef: outcome.inquiryId,
        dateOfBirth: outcome.dateOfBirth,
      });
      if (updated === null) {
        // Stale or foreign inquiry (the user restarted KYC, or the reference
        // id does not belong to this account). Acknowledge the webhook so
        // Persona stops retrying, but change nothing.
        this.logger.warn(
          `ignored kyc.completed for user ${outcome.userId}: inquiry does not match the active one`,
        );
      }
      return;
    }
    // kyc.failed / kyc.expired / ignored:
    //   The user row is intentionally NOT mutated. The applicant can retry,
    //   and we don't want a transient Persona issue to lock them out. The
    //   webhook controller has already acked the event (204) so Persona will
    //   not retry.
  }
}

function projectMembership(
  membership: DispensaryStaffMember,
  dispensary: Dispensary,
): DispensaryMembership {
  const displayName = dispensary.dba ?? dispensary.legalName;
  const acceptedAt = membership.acceptedAt;
  // joinedAt = acceptedAt when accepted, otherwise the invited_at marker.
  // Both columns are NOT NULL in the schema (invited_at has a default), so
  // the fallback is always a real date.
  const joinedAt = acceptedAt ?? membership.invitedAt;
  return {
    dispensaryId: dispensary.id,
    dispensaryName: displayName,
    id: dispensary.id,
    displayName,
    staffRole: membership.role,
    acceptedAt: acceptedAt === null ? null : acceptedAt.toISOString(),
    joinedAt: joinedAt.toISOString(),
  };
}
