import { RepositoryError } from '@dankdash/types';
import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { openColumn, sealColumn } from '../column-protection.js';
import { ENCRYPTION_CONTEXT } from '../encryption.js';
import { type GeoPoint, type GeoPolygon } from '../schema/custom-types.js';
import {
  dispensaries,
  dispensaryStaff,
  type Dispensary,
  type DispensaryDbInsert,
  type DispensaryStaffMember,
  type NewDispensary,
  type NewDispensaryStaffMember,
} from '../schema/dispensaries.js';
import { type StaffRole } from '../schema/enums.js';
import { parsePoint, parsePolygon, pointToSql, polygonToSql } from '../schema/geo.js';
import { users } from '../schema/identity.js';
import { BaseRepository, newId } from './base.js';

/**
 * Wire shape for a staff row joined with the underlying user. The portal
 * staff page reads every field except `permissions` (Phase 15.4 surfaces a
 * fixed role grid; per-permission overrides land later). `removedAt` is
 * carried so the portal can render a "Removed" row when an operator wants
 * historic context — actively filtering it out on the SQL side would hide
 * the trail an owner needs to audit who used to have access.
 */
export interface StaffWithUserRow {
  readonly id: string;
  readonly dispensaryId: string;
  readonly userId: string;
  readonly role: StaffRole;
  readonly invitedAt: Date;
  readonly invitedBy: string | null;
  readonly acceptedAt: Date | null;
  readonly removedAt: Date | null;
  readonly email: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly mfaEnabled: boolean;
  readonly lastLoginAt: Date | null;
}

export interface CreateDispensaryInput extends Omit<NewDispensary, 'location' | 'deliveryPolygon'> {
  readonly location: GeoPoint;
  readonly deliveryPolygon: GeoPolygon;
}

interface DispensaryRow extends Omit<Dispensary, 'location' | 'deliveryPolygon'> {
  readonly location: string;
  readonly deliveryPolygon: string;
  readonly aeropayAccountRefEnc: Uint8Array | null;
}

const LOCATION_SQL = sql<string>`ST_AsGeoJSON(${dispensaries.location})`;
const POLYGON_SQL = sql<string>`ST_AsGeoJSON(${dispensaries.deliveryPolygon})`;

const SELECT_COLUMNS = {
  id: dispensaries.id,
  legalName: dispensaries.legalName,
  dba: dispensaries.dba,
  licenseNumber: dispensaries.licenseNumber,
  licenseType: dispensaries.licenseType,
  licenseIssuedAt: dispensaries.licenseIssuedAt,
  licenseExpiresAt: dispensaries.licenseExpiresAt,
  metrcFacilityId: dispensaries.metrcFacilityId,
  metrcApiKeyEnc: dispensaries.metrcApiKeyEnc,
  posProvider: dispensaries.posProvider,
  posCredentialsEnc: dispensaries.posCredentialsEnc,
  posLastSyncedAt: dispensaries.posLastSyncedAt,
  addressLine1: dispensaries.addressLine1,
  addressLine2: dispensaries.addressLine2,
  city: dispensaries.city,
  region: dispensaries.region,
  postalCode: dispensaries.postalCode,
  location: LOCATION_SQL,
  deliveryPolygon: POLYGON_SQL,
  hoursJson: dispensaries.hoursJson,
  phone: dispensaries.phone,
  email: dispensaries.email,
  logoImageKey: dispensaries.logoImageKey,
  heroImageKey: dispensaries.heroImageKey,
  brandColorHex: dispensaries.brandColorHex,
  aeropayAccountRef: dispensaries.aeropayAccountRef,
  aeropayAccountRefEnc: dispensaries.aeropayAccountRefEnc,
  isAcceptingOrders: dispensaries.isAcceptingOrders,
  ratingAvg: dispensaries.ratingAvg,
  ratingCount: dispensaries.ratingCount,
  status: dispensaries.status,
  createdAt: dispensaries.createdAt,
  updatedAt: dispensaries.updatedAt,
  deletedAt: dispensaries.deletedAt,
} as const;

function inflateDispensary(row: DispensaryRow): Dispensary {
  const { aeropayAccountRefEnc, ...rest } = row;
  return {
    ...rest,
    aeropayAccountRef: openColumn(
      aeropayAccountRefEnc,
      rest.aeropayAccountRef,
      ENCRYPTION_CONTEXT.DISPENSARY_AEROPAY_ACCOUNT_REF,
    ),
    location: parsePoint(row.location),
    deliveryPolygon: parsePolygon(row.deliveryPolygon),
  };
}

/**
 * Result of a staff mutation that must preserve the last-owner invariant.
 * See {@link DispensaryStaffRepository.mutateWithOwnerGuard}.
 */
export type GuardedStaffMutationResult =
  | { readonly status: 'ok'; readonly member: DispensaryStaffMember }
  | { readonly status: 'not_found' }
  | { readonly status: 'last_owner' }
  | { readonly status: 'forbidden' };

/** The staff member performing a guarded mutation (L-14). */
export interface GuardedStaffMutationActor {
  /** The actor's per-dispensary role at the time of the request. */
  readonly staffRole: StaffRole;
}

export type GuardedStaffMutation =
  | { readonly kind: 'role'; readonly role: StaffRole }
  | { readonly kind: 'remove'; readonly at: Date };

/**
 * Seal the Restricted payout bank ref (audit M-17): a write that carries
 * `aeropayAccountRef` stores it in `aeropay_account_ref_enc` and clears the
 * legacy plaintext column; absent leaves both untouched.
 */
function sealDispensaryWrite<T extends { readonly aeropayAccountRef?: string | null | undefined }>(
  input: T,
): Omit<T, 'aeropayAccountRef'> &
  Pick<DispensaryDbInsert, 'aeropayAccountRef' | 'aeropayAccountRefEnc'> {
  const { aeropayAccountRef, ...rest } = input;
  if (aeropayAccountRef === undefined) return rest;
  return {
    ...rest,
    aeropayAccountRef: null,
    aeropayAccountRefEnc:
      sealColumn(aeropayAccountRef, ENCRYPTION_CONTEXT.DISPENSARY_AEROPAY_ACCOUNT_REF) ?? null,
  };
}

export class DispensariesRepository extends BaseRepository {
  /**
   * Lightweight status probe for authorization (VendorContextGuard): no geo
   * projection. Null when the row does not exist.
   */
  async findAccessState(
    id: string,
  ): Promise<{ readonly status: Dispensary['status']; readonly deletedAt: Date | null } | null> {
    const [row] = await this.db
      .select({ status: dispensaries.status, deletedAt: dispensaries.deletedAt })
      .from(dispensaries)
      .where(eq(dispensaries.id, id))
      .limit(1);
    return row ?? null;
  }

  async findById(id: string): Promise<Dispensary | null> {
    const [row] = await this.db
      .select(SELECT_COLUMNS)
      .from(dispensaries)
      .where(eq(dispensaries.id, id))
      .limit(1);
    return row === undefined ? null : inflateDispensary(row);
  }

  async findByLicenseNumber(licenseNumber: string): Promise<Dispensary | null> {
    const [row] = await this.db
      .select(SELECT_COLUMNS)
      .from(dispensaries)
      .where(eq(dispensaries.licenseNumber, licenseNumber))
      .limit(1);
    return row === undefined ? null : inflateDispensary(row);
  }

  async listActive(): Promise<readonly Dispensary[]> {
    const rows = await this.db
      .select(SELECT_COLUMNS)
      .from(dispensaries)
      .where(and(eq(dispensaries.status, 'active'), isNull(dispensaries.deletedAt)));
    return rows.map((row) => inflateDispensary(row));
  }

  /**
   * Bulk lookup by id — hydrates a favorites page (or any id set) in one round
   * trip rather than N `findById` calls. Returns rows regardless of status /
   * tombstone; the caller applies the same active-only filter `getById` uses.
   */
  async findManyByIds(ids: readonly string[]): Promise<readonly Dispensary[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .select(SELECT_COLUMNS)
      .from(dispensaries)
      .where(inArray(dispensaries.id, ids));
    return rows.map((row) => inflateDispensary(row));
  }

  /**
   * Authoritative delivery geofence: `ST_Contains(delivery_polygon, point)`
   * evaluated by PostGIS. Checkout runs this inside its transaction and feeds
   * the result to the compliance engine's geofence rule, so the snapshotted
   * evaluation reflects the database answer rather than the engine's JS
   * ray-casting fallback (audit L-17). `false` when the dispensary row does
   * not exist.
   */
  async deliveryPolygonContains(dispensaryId: string, point: GeoPoint): Promise<boolean> {
    const pointExpr = pointToSql(point);
    const [row] = await this.db
      .select({
        inside: sql<boolean>`ST_Contains(${dispensaries.deliveryPolygon}::geometry, ${pointExpr}::geometry)`,
      })
      .from(dispensaries)
      .where(eq(dispensaries.id, dispensaryId))
      .limit(1);
    return row?.inside === true;
  }

  async listDeliveringTo(point: GeoPoint): Promise<readonly Dispensary[]> {
    const pointExpr = pointToSql(point);
    const rows = await this.db
      .select(SELECT_COLUMNS)
      .from(dispensaries)
      .where(
        and(
          eq(dispensaries.status, 'active'),
          eq(dispensaries.isAcceptingOrders, true),
          isNull(dispensaries.deletedAt),
          sql`ST_Contains(${dispensaries.deliveryPolygon}::geometry, ${pointExpr}::geometry)`,
        ),
      );
    return rows.map((row) => inflateDispensary(row));
  }

  async create(input: CreateDispensaryInput): Promise<Dispensary> {
    const id = input.id ?? newId();
    const [inserted] = await this.db
      .insert(dispensaries)
      .values({
        ...sealDispensaryWrite(input),
        id,
        location: pointToSql(input.location),
        deliveryPolygon: polygonToSql(input.deliveryPolygon),
      })
      .returning({ id: dispensaries.id });
    if (inserted === undefined) throw new RepositoryError('dispensaries insert returned no row');
    const row = await this.findById(inserted.id);
    if (row === null)
      throw new RepositoryError(`dispensaries ${inserted.id} disappeared after insert`);
    return row;
  }

  async setAcceptingOrders(id: string, accepting: boolean): Promise<void> {
    await this.db
      .update(dispensaries)
      .set({ isAcceptingOrders: accepting, updatedAt: new Date() })
      .where(eq(dispensaries.id, id));
  }

  /**
   * Partial admin update. Identity-shaped fields (id, createdAt, deletedAt,
   * licenseNumber) and the status/location write paths are excluded from
   * `patch` — those go through `updateStatus` / dedicated geo setters so the
   * audit trail stays specific. `deliveryPolygon` is accepted as GeoJSON and
   * wrapped through `polygonToSql` here (never spread raw into `.set()`,
   * which would write GeoJSON text to the geography column).
   *
   * Returns `null` when no row matches the id (caller turns this into 404).
   */
  async update(
    id: string,
    patch: Partial<
      Omit<
        NewDispensary,
        | 'id'
        | 'createdAt'
        | 'updatedAt'
        | 'deletedAt'
        | 'licenseNumber'
        | 'status'
        | 'location'
        | 'deliveryPolygon'
      >
    > & { readonly deliveryPolygon?: GeoPolygon },
  ): Promise<Dispensary | null> {
    const { deliveryPolygon, ...columns } = patch;
    const [updated] = await this.db
      .update(dispensaries)
      .set({
        ...sealDispensaryWrite(columns),
        ...(deliveryPolygon !== undefined
          ? { deliveryPolygon: polygonToSql(deliveryPolygon) }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(dispensaries.id, id))
      .returning({ id: dispensaries.id });
    if (updated === undefined) return null;
    return this.findById(updated.id);
  }

  async updateStatus(id: string, status: Dispensary['status']): Promise<Dispensary | null> {
    const [updated] = await this.db
      .update(dispensaries)
      .set({ status, updatedAt: new Date() })
      .where(eq(dispensaries.id, id))
      .returning({ id: dispensaries.id });
    if (updated === undefined) return null;
    return this.findById(updated.id);
  }

  /**
   * Fold one post-delivery rating into the running dispensary aggregate.
   * The new average is computed on the row itself in a single UPDATE —
   * `newAvg = (avg * count + rating) / (count + 1)` — never read-modify-
   * written in JS, so concurrent ratings on the same dispensary serialise
   * on the row lock and cannot lose an increment. The arithmetic runs in
   * Postgres `numeric` (rating_avg is `NUMERIC(3,2)`, count is `integer`),
   * so there is no float rounding; `round(…, 2)` pins the stored scale.
   * Feeds `dispensaries.rating_avg`/`rating_count`, which the dispatch
   * scorer and menu ranking read. Callers must scope this to one rating
   * per order (the `rated_at` one-shot guard) so no rating is folded twice.
   */
  async applyRating(id: string, rating: number): Promise<void> {
    await this.db
      .update(dispensaries)
      .set({
        ratingAvg: sql`round((coalesce(${dispensaries.ratingAvg}, 0) * ${dispensaries.ratingCount} + ${rating}) / (${dispensaries.ratingCount} + 1), 2)`,
        ratingCount: sql`${dispensaries.ratingCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(dispensaries.id, id));
  }
}

export class DispensaryStaffRepository extends BaseRepository {
  async findByDispensaryAndUser(
    dispensaryId: string,
    userId: string,
  ): Promise<DispensaryStaffMember | null> {
    const [row] = await this.db
      .select()
      .from(dispensaryStaff)
      .where(
        and(eq(dispensaryStaff.dispensaryId, dispensaryId), eq(dispensaryStaff.userId, userId)),
      )
      .limit(1);
    return row ?? null;
  }

  async listActiveForDispensary(dispensaryId: string): Promise<readonly DispensaryStaffMember[]> {
    return this.db
      .select()
      .from(dispensaryStaff)
      .where(
        and(eq(dispensaryStaff.dispensaryId, dispensaryId), isNull(dispensaryStaff.removedAt)),
      );
  }

  async listActiveForUser(userId: string): Promise<readonly DispensaryStaffMember[]> {
    return this.db
      .select()
      .from(dispensaryStaff)
      .where(and(eq(dispensaryStaff.userId, userId), isNull(dispensaryStaff.removedAt)));
  }

  /**
   * Staff roster joined with the underlying users row. Used by the
   * vendor-portal staff page (Phase 15.4) — returns every membership the
   * dispensary has ever held (active and removed) so the operator can see
   * who used to have access. Ordered: active first (removedAt NULL), then
   * by invitedAt desc within each group, so the most recent invite is at
   * the top of the list.
   */
  async listWithUserForDispensary(dispensaryId: string): Promise<readonly StaffWithUserRow[]> {
    const rows = await this.db
      .select({
        id: dispensaryStaff.id,
        dispensaryId: dispensaryStaff.dispensaryId,
        userId: dispensaryStaff.userId,
        role: dispensaryStaff.role,
        invitedAt: dispensaryStaff.invitedAt,
        invitedBy: dispensaryStaff.invitedBy,
        acceptedAt: dispensaryStaff.acceptedAt,
        removedAt: dispensaryStaff.removedAt,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        mfaEnabled: users.mfaEnabled,
        lastLoginAt: users.lastLoginAt,
      })
      .from(dispensaryStaff)
      .innerJoin(users, eq(users.id, dispensaryStaff.userId))
      .where(eq(dispensaryStaff.dispensaryId, dispensaryId))
      .orderBy(sql`${dispensaryStaff.removedAt} IS NOT NULL`, desc(dispensaryStaff.invitedAt));
    return rows;
  }

  async findById(id: string): Promise<DispensaryStaffMember | null> {
    const [row] = await this.db
      .select()
      .from(dispensaryStaff)
      .where(eq(dispensaryStaff.id, id))
      .limit(1);
    return row ?? null;
  }

  async invite(
    input: Omit<NewDispensaryStaffMember, 'id'> & { readonly id?: string },
  ): Promise<DispensaryStaffMember> {
    const [row] = await this.db
      .insert(dispensaryStaff)
      .values({ ...input, id: input.id ?? newId() })
      .returning();
    if (row === undefined) throw new RepositoryError('dispensary_staff insert returned no row');
    return row;
  }

  async updateRole(id: string, role: StaffRole): Promise<DispensaryStaffMember | null> {
    const [row] = await this.db
      .update(dispensaryStaff)
      .set({ role })
      .where(eq(dispensaryStaff.id, id))
      .returning();
    return row ?? null;
  }

  async accept(id: string, at: Date): Promise<void> {
    await this.db.update(dispensaryStaff).set({ acceptedAt: at }).where(eq(dispensaryStaff.id, id));
  }

  /**
   * Accepts the caller's own pending invite. Conditional on the row being
   * active and not yet accepted, so a removed invite cannot be accepted and a
   * double-accept is a no-op. Returns the accepted row or null.
   */
  async acceptInvite(
    dispensaryId: string,
    userId: string,
    at: Date,
  ): Promise<DispensaryStaffMember | null> {
    const [row] = await this.db
      .update(dispensaryStaff)
      .set({ acceptedAt: at })
      .where(
        and(
          eq(dispensaryStaff.dispensaryId, dispensaryId),
          eq(dispensaryStaff.userId, userId),
          isNull(dispensaryStaff.removedAt),
          isNull(dispensaryStaff.acceptedAt),
        ),
      )
      .returning();
    return row ?? null;
  }

  /**
   * Re-invites a previously removed member by UPDATING their existing row
   * (M-29). The `(dispensary_id, user_id)` unique constraint means a second
   * INSERT can never succeed. Conditional on `removed_at IS NOT NULL` so it
   * cannot clobber an active membership. Acceptance is reset: the invitee
   * confirms again.
   */
  async reinvite(
    id: string,
    input: { readonly role: StaffRole; readonly invitedBy: string; readonly invitedAt: Date },
  ): Promise<DispensaryStaffMember | null> {
    const [row] = await this.db
      .update(dispensaryStaff)
      .set({
        role: input.role,
        invitedBy: input.invitedBy,
        invitedAt: input.invitedAt,
        acceptedAt: null,
        removedAt: null,
      })
      .where(and(eq(dispensaryStaff.id, id), isNotNull(dispensaryStaff.removedAt)))
      .returning();
    return row ?? null;
  }

  /**
   * Attaches `userId` as an ACCEPTED owner of a dispensary (admin
   * provisioning, C-6): inserts the row, or revives / promotes an existing
   * one. Runs in one statement via ON CONFLICT on the unique pair.
   */
  async upsertAcceptedOwner(input: {
    readonly dispensaryId: string;
    readonly userId: string;
    readonly invitedBy: string | null;
    readonly at: Date;
  }): Promise<DispensaryStaffMember> {
    const [row] = await this.db
      .insert(dispensaryStaff)
      .values({
        id: newId(),
        dispensaryId: input.dispensaryId,
        userId: input.userId,
        role: 'owner',
        invitedBy: input.invitedBy,
        invitedAt: input.at,
        acceptedAt: input.at,
      })
      .onConflictDoUpdate({
        target: [dispensaryStaff.dispensaryId, dispensaryStaff.userId],
        set: {
          role: 'owner',
          acceptedAt: sql`COALESCE(${dispensaryStaff.acceptedAt}, ${input.at.toISOString()}::timestamptz)`,
          removedAt: null,
        },
      })
      .returning();
    if (row === undefined) throw new RepositoryError('dispensary_staff upsert returned no row');
    return row;
  }

  /**
   * Applies a role change or removal while preserving the invariant that a
   * dispensary keeps at least one ACCEPTED active owner (L-14).
   *
   * Everything runs in one transaction. It first locks every active owner
   * row of the dispensary plus the target row (`FOR UPDATE`), then counts the
   * accepted owners other than the target. Two concurrent demotions of the
   * last two owners therefore serialize: the second sees the first one's
   * committed demotion and is refused with `last_owner`.
   *
   * The owner-only rule (only an owner may change or remove an owner row) is
   * also re-checked here against the LOCKED target, so a manager's demotion
   * or removal that races an owner's concurrent promotion of the same member
   * to `owner` is refused with `forbidden` instead of applying to what is
   * now an owner row.
   */
  async mutateWithOwnerGuard(
    dispensaryId: string,
    staffId: string,
    mutation: GuardedStaffMutation,
    actor: GuardedStaffMutationActor,
  ): Promise<GuardedStaffMutationResult> {
    return this.db.transaction(async (tx) => {
      await tx
        .select({ id: dispensaryStaff.id })
        .from(dispensaryStaff)
        .where(
          and(
            eq(dispensaryStaff.dispensaryId, dispensaryId),
            eq(dispensaryStaff.role, 'owner'),
            isNull(dispensaryStaff.removedAt),
          ),
        )
        .orderBy(dispensaryStaff.id)
        .for('update');
      const [target] = await tx
        .select()
        .from(dispensaryStaff)
        .where(
          and(
            eq(dispensaryStaff.id, staffId),
            eq(dispensaryStaff.dispensaryId, dispensaryId),
            isNull(dispensaryStaff.removedAt),
          ),
        )
        .for('update');
      if (target === undefined) return { status: 'not_found' } as const;
      if (target.role === 'owner' && actor.staffRole !== 'owner') {
        return { status: 'forbidden' } as const;
      }

      const losesOwner =
        target.role === 'owner' &&
        target.acceptedAt !== null &&
        (mutation.kind === 'remove' || mutation.role !== 'owner');
      if (losesOwner) {
        const [others] = await tx
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(dispensaryStaff)
          .where(
            and(
              eq(dispensaryStaff.dispensaryId, dispensaryId),
              eq(dispensaryStaff.role, 'owner'),
              isNull(dispensaryStaff.removedAt),
              isNotNull(dispensaryStaff.acceptedAt),
              ne(dispensaryStaff.id, staffId),
            ),
          );
        if ((others?.count ?? 0) < 1) return { status: 'last_owner' } as const;
      }

      const [updated] = await tx
        .update(dispensaryStaff)
        .set(mutation.kind === 'role' ? { role: mutation.role } : { removedAt: mutation.at })
        .where(eq(dispensaryStaff.id, staffId))
        .returning();
      if (updated === undefined) return { status: 'not_found' } as const;
      return { status: 'ok', member: updated } as const;
    });
  }

  async remove(id: string, at: Date): Promise<void> {
    await this.db.update(dispensaryStaff).set({ removedAt: at }).where(eq(dispensaryStaff.id, id));
  }

  /**
   * Count of staff at a given role that are still active. The staff
   * service uses this for the "don't remove the last owner" invariant —
   * demoting or removing the last active owner would lock the dispensary
   * out of owner-only operations forever.
   */
  async countActiveByRole(dispensaryId: string, role: StaffRole): Promise<number> {
    const [row] = await this.db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(dispensaryStaff)
      .where(
        and(
          eq(dispensaryStaff.dispensaryId, dispensaryId),
          eq(dispensaryStaff.role, role),
          isNull(dispensaryStaff.removedAt),
        ),
      );
    return row?.count ?? 0;
  }
}
