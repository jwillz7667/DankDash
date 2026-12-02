/**
 * Driver-self onboarding service (Phase 19 completion).
 *
 *   me(userId)            — GET /v1/driver/me. The driver-self
 *                           projection. Throws NotFoundError (→ 404)
 *                           when the principal has no `drivers` row; the
 *                           iOS client reads that 404 as "not a driver
 *                           yet" and routes to onboarding.
 *
 *   apply(userId, body)   — POST /v1/driver/applications. The
 *                           self-service counterpart to
 *                           AdminDriversService.create: it inserts a
 *                           PENDING `drivers` row (background check not
 *                           yet passed). It does NOT change the
 *                           principal's role (audit 2026-12-02 L-3):
 *                           only a `customer` account may apply, and it
 *                           stays a customer until an admin activates the
 *                           application (PATCH /v1/admin/drivers/:id sets
 *                           `backgroundCheckPassedAt`, which promotes the
 *                           user to `driver` in the same tx). Promoting at
 *                           apply time handed driver-only routes to
 *                           unvetted accounts and demoted any staff or
 *                           admin account that applied.
 *
 * Pending vs active is modelled by `backgroundCheckPassedAt`: null means
 * "applied, awaiting review"; a date means "cleared". The dispatcher
 * (Phase 8.3) already excludes drivers with a null background-check date
 * from offer assignment, so a pending self-applied driver is inert until
 * an admin clears them — they can sign in and watch the pending screen,
 * but they receive no orders.
 *
 * `apply` is idempotent on the user's driver row:
 *   - no row            → create pending (customer accounts only; any
 *                          other role is 403 DRIVER_APPLICATION_FORBIDDEN)
 *   - pending row exists → refresh the vehicle details from the latest
 *                          submission, stay pending (a re-submission)
 *   - active row exists  → no-op, report `approved` so the client
 *                          re-routes to the shift home on its next poll
 * A hard 409 here would dead-end the iOS flow (the client retries the
 * stored draft on relaunch); idempotency keeps the flow recoverable.
 *
 * Document blobs are NOT persisted here — see the DTO header. The
 * manifest is validated at the boundary; the bytes go nowhere until the
 * presigned-upload surface exists. The pending row therefore carries a
 * null `insuranceDocKey` until that surface lands and an admin (or a
 * future upload callback) populates it.
 */
import {
  DriversRepository,
  UsersRepository,
  type Database,
  type DocumentHasher,
  type NewDriver,
} from '@dankdash/db';
import { DOCUMENT_HASH_CONTEXT } from '@dankdash/db';
import { DriverError, NotFoundError, RepositoryError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import { projectDriver } from '../driver.projection.js';
import type { DriverResponse } from '../dto/index.js';
import type { DriverApplicationRequest, DriverApplicationResponse } from './dto/index.js';

export interface DriverOnboardingScopedRepos {
  readonly drivers: DriversRepository;
  readonly users: UsersRepository;
}
export type DriverOnboardingScopedReposFactory = (db: Database) => DriverOnboardingScopedRepos;

@Injectable()
export class DriverOnboardingService {
  constructor(
    private readonly drivers: DriversRepository,
    private readonly users: UsersRepository,
    private readonly db: Database,
    private readonly scopedReposFor: DriverOnboardingScopedReposFactory,
    private readonly hasher: DocumentHasher,
  ) {}

  async me(userId: string): Promise<DriverResponse> {
    const driver = await this.drivers.findByUserId(userId);
    if (driver === null) {
      // No driver row for this principal. The client contract reads a
      // 404 here as "signed-in user is not a driver" and routes to the
      // onboarding flow — see DriverAppAPIClient.getMe / DriverRootFeature.
      throw new NotFoundError('Driver', userId);
    }
    return projectDriver(driver);
  }

  async apply(userId: string, body: DriverApplicationRequest): Promise<DriverApplicationResponse> {
    const user = await this.users.findById(userId);
    if (user?.deletedAt !== null) {
      // The principal authenticated moments ago; a missing or tombstoned
      // user row here is a hard inconsistency, not a client error.
      throw new RepositoryError('DriverOnboardingService.apply: authenticated user not found', {
        userId,
      });
    }

    const existing = await this.drivers.findByUserId(userId);
    if (existing !== null) {
      if (existing.backgroundCheckPassedAt !== null) {
        // Already an active driver — the app routes activated drivers to
        // the shift home, so this is a stale resubmission. Report the
        // activated state and let the next `me` poll re-route the client.
        return { applicationId: existing.id, status: 'approved', queuePosition: null };
      }
      // Pending row already exists — treat the new submission as an
      // update to the vehicle details and keep the application in queue.
      // Vehicle columns are the only patchable fields the client owns;
      // license number and identity are immutable post-create.
      const updated = await this.drivers.update(existing.id, {
        vehicleMake: body.vehicleMake,
        vehicleModel: body.vehicleModel,
        vehicleYear: body.vehicleYear,
        vehiclePlate: body.vehiclePlate,
        vehicleColor: body.vehicleColor,
      });
      return {
        applicationId: updated?.id ?? existing.id,
        status: 'pending',
        queuePosition: null,
      };
    }

    if (user.role !== 'customer') {
      // Staff, admin and driver accounts never self-apply: an owner or
      // admin applying would otherwise end up with a second identity on
      // the same login, and a driver already has a profile.
      throw new DriverError(
        'DRIVER_APPLICATION_FORBIDDEN',
        'only customer accounts can apply to drive',
        { userId, role: user.role },
      );
    }

    const licenseNumberHash = this.hasher.hash(
      body.licenseNumber,
      DOCUMENT_HASH_CONTEXT.DRIVER_LICENSE_NUMBER,
    );

    const insertInput: Omit<NewDriver, 'id'> = {
      userId,
      licenseNumberHash,
      vehicleMake: body.vehicleMake,
      vehicleModel: body.vehicleModel,
      vehicleYear: body.vehicleYear,
      vehiclePlate: body.vehiclePlate,
      vehicleColor: body.vehicleColor,
      insuranceDocKey: null,
      insuranceExpiresAt: null,
      // Pending until an admin clears the background check. Self-apply
      // can never set this — activation is an operator-only action.
      backgroundCheckPassedAt: null,
      backgroundCheckProviderRef: null,
    };

    const created = await this.db.transaction(async (tx) => {
      const scoped = this.scopedReposFor(tx);
      // Re-check the user inside the tx: the pre-check ran outside it, so
      // a concurrent soft-delete would otherwise leave a drivers row
      // pointing at a tombstone. If the user is gone the tx rolls back.
      const current = await scoped.users.findById(userId);
      if (current?.deletedAt !== null) {
        throw new RepositoryError(`DriverOnboardingService.apply: user ${userId} vanished mid-tx`, {
          userId,
        });
      }
      return scoped.drivers.create(insertInput);
    });

    return { applicationId: created.id, status: 'pending', queuePosition: null };
  }
}
