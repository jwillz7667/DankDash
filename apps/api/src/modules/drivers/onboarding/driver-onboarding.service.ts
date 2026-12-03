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
 * Documents (audit H-21): the scans upload first to the PRIVATE bucket via
 * `presignDocumentUpload`; the application then names them by key, and
 * every key is verified (own prefix + kind, exists, size, type) before it
 * is persisted on `license_doc_key` / `insurance_doc_key` /
 * `registration_doc_key`. A resubmission re-verifies and replaces the keys.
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
import { type DriverDocumentsService } from './driver-documents.service.js';
import type { DriverResponse } from '../dto/index.js';
import type {
  DocumentUploadRequest,
  DocumentUploadResponse,
  DriverApplicationRequest,
  DriverApplicationResponse,
} from './dto/index.js';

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
    private readonly documents: DriverDocumentsService,
  ) {}

  /**
   * POST /v1/driver/applications/document-uploads. Same population as
   * `apply`: a customer account, or a user who already has an application
   * (a resubmission replacing a scan).
   */
  async presignDocumentUpload(
    userId: string,
    body: DocumentUploadRequest,
  ): Promise<DocumentUploadResponse> {
    const user = await this.users.findById(userId);
    if (user?.deletedAt !== null) {
      throw new RepositoryError('DriverOnboardingService: authenticated user not found', {
        userId,
      });
    }
    if (user.role !== 'customer' && (await this.drivers.findByUserId(userId)) === null) {
      throw new DriverError(
        'DRIVER_APPLICATION_FORBIDDEN',
        'only customer accounts can apply to drive',
        { userId, role: user.role },
      );
    }
    return this.documents.presignUpload(userId, body);
  }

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
      // update to the vehicle details + document keys and keep the
      // application in queue. License number and identity are immutable
      // post-create.
      const documentKeys = await this.documents.verifyApplicationDocuments(userId, body.documents);
      const updated = await this.drivers.update(existing.id, {
        vehicleMake: body.vehicleMake,
        vehicleModel: body.vehicleModel,
        vehicleYear: body.vehicleYear,
        vehiclePlate: body.vehiclePlate,
        vehicleColor: body.vehicleColor,
        ...documentKeys,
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

    // Verified before anything is written: a bad key rejects the whole
    // application (422 DRIVER_DOCUMENT_INVALID).
    const documentKeys = await this.documents.verifyApplicationDocuments(userId, body.documents);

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
      insuranceDocKey: documentKeys.insuranceDocKey ?? null,
      licenseDocKey: documentKeys.licenseDocKey ?? null,
      registrationDocKey: documentKeys.registrationDocKey ?? null,
      // The expiry is read off the insurance card by ops at review; the
      // shift / accept / claim gates refuse a driver until it is set.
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
