/**
 * Addresses service — user-scoped CRUD on `user_addresses`.
 *
 *   listForUser(userId)              → all non-deleted addresses, default
 *                                       first, then most recently created.
 *   create(userId, body)             → server-side geocode + insert +
 *                                       optional default flip. The stored
 *                                       location comes from the API's own
 *                                       geocoder (audit H-2); the client's
 *                                       coordinates are only a drift check.
 *   update(userId, id, patch)        → partial update. `isDefault: true`
 *                                       routes through the atomic singleton
 *                                       flip so two rows can never both be
 *                                       default. Cross-user PATCH returns
 *                                       404 (same shape as missing row,
 *                                       so a probe cannot distinguish
 *                                       ownership from existence).
 *   remove(userId, id)               → soft-delete. Same ownership pre-flight
 *                                       as update (cross-user / missing /
 *                                       already-deleted → 404). The row is
 *                                       retained (deleted_at set, default
 *                                       flag cleared) so historical orders
 *                                       that referenced it keep a valid FK;
 *                                       listForUser already filters it out.
 *
 * The service uses the FactoryProvider + scoped-repos closure pattern
 * established by CartModule + OrdersModule: the DI container supplies the
 * `Database` singleton, the factory builds tx-bound repositories on
 * demand. When Phase 19+ wraps create-or-update in a transaction (e.g.
 * to publish a `address.created` event), the closure already keys repos
 * to the `tx` Database the wrapper hands in.
 *
 * Server-side geocoding (audit H-2, supersedes ADR 0006's client-only
 * decision): trusting the client's coordinates let a Hudson, WI street
 * address with Twin Cities coordinates pass the delivery geofence, so a
 * driver would carry cannabis across state lines. Every create, and every
 * PATCH that touches a location-bearing field (or edits a not-yet-validated
 * row), now runs `verifyDeliveryAddress`: the street address is geocoded by
 * the API, rejected unless it resolves inside Minnesota, rejected if the
 * client's pin drifts too far from it, and the GEOCODED point is what gets
 * stored, with `is_validated = true`. Checkout refuses addresses that are
 * not validated.
 */
import { type Database, type UserAddress, type UserAddressesRepository } from '@dankdash/db';
import { ConflictError, NotFoundError } from '@dankdash/types';
import { Injectable } from '@nestjs/common';
import {
  verifyDeliveryAddress,
  type AddressVerificationOptions,
  type VerifiedDeliveryAddress,
} from '../geocoding/address-verification.js';
import type { GeocodingService } from '../geocoding/geocoding.types.js';
import type {
  CreateAddressRequestDto,
  ListAddressesResponse,
  PatchAddressRequestDto,
  UserAddressResponse,
} from './dto/index.js';

/**
 * Verified PATCH attempts before giving up with 409. Each lost race means a
 * concurrent edit of the same address landed in between; three in a row is
 * a client hammering one row.
 */
const MAX_VERIFIED_UPDATE_ATTEMPTS = 3;

export interface AddressesScopedRepos {
  readonly userAddresses: UserAddressesRepository;
}

export type AddressesScopedReposFactory = (db: Database) => AddressesScopedRepos;

@Injectable()
export class AddressesService {
  constructor(
    private readonly db: Database,
    private readonly reposFor: AddressesScopedReposFactory,
    private readonly geocoder: GeocodingService,
    private readonly verification: AddressVerificationOptions,
    /** Test seam. */
    private readonly clock: () => Date = (): Date => new Date(),
  ) {}

  async listForUser(userId: string): Promise<ListAddressesResponse> {
    const rows = await this.reposFor(this.db).userAddresses.listForUser(userId);
    return { addresses: rows.map((row) => toResponse(row)) };
  }

  async create(userId: string, body: CreateAddressRequestDto): Promise<UserAddressResponse> {
    // Geocode before touching the DB: a rejected address writes nothing.
    const verified = await verifyDeliveryAddress(
      this.geocoder,
      {
        line1: body.line1,
        line2: body.line2 ?? null,
        city: body.city,
        region: body.region,
        postalCode: body.postalCode,
        country: body.country,
        clientLocation: { latitude: body.latitude, longitude: body.longitude },
      },
      this.verification,
    );
    const repos = this.reposFor(this.db).userAddresses;
    const created = await repos.create({
      userId,
      label: body.label ?? null,
      line1: body.line1,
      line2: body.line2 ?? null,
      city: body.city,
      region: verified.region,
      postalCode: body.postalCode,
      country: verified.country,
      location: toGeoPoint(verified),
      isValidated: true,
      validatedAt: this.clock(),
      deliveryInstructions: body.deliveryInstructions ?? null,
      // `isDefault` is never set inline — even when `setAsDefault` is true
      // the canonical path is repo.setDefault, which atomically clears the
      // previous holder. Inline-setting would race with an existing default.
      isDefault: false,
    });
    if (body.setAsDefault === true) {
      await repos.setDefault(userId, created.id);
    }
    const refreshed = await repos.findById(created.id);
    if (refreshed === null) {
      throw new NotFoundError('UserAddress', created.id);
    }
    return toResponse(refreshed);
  }

  async update(
    userId: string,
    id: string,
    patch: PatchAddressRequestDto,
  ): Promise<UserAddressResponse> {
    const repos = this.reposFor(this.db).userAddresses;

    const touchesLocation =
      patch.line1 !== undefined ||
      patch.city !== undefined ||
      patch.region !== undefined ||
      patch.postalCode !== undefined ||
      patch.country !== undefined ||
      patch.latitude !== undefined;
    const hasFieldEdits =
      touchesLocation ||
      patch.label !== undefined ||
      patch.line2 !== undefined ||
      patch.deliveryInstructions !== undefined;

    // A verified write is conditional on the geocoded fields being unchanged
    // since we read them, so two concurrent PATCHes (one editing the street,
    // one the city) cannot combine into an address nobody geocoded. On a
    // lost race, re-read, re-geocode the new merge and try again.
    for (let attempt = 1; ; attempt += 1) {
      // Pre-flight ownership check. RLS already guards reads, but doing this
      // explicitly lets us return 404 (instead of relying on a no-rows-updated
      // signal that could mask a genuine repo failure). The same row shape as
      // a missing record means a cross-user probe cannot distinguish the two.
      const existing = await repos.findById(id);
      if (existing?.userId !== userId || existing.deletedAt !== null) {
        throw new NotFoundError('UserAddress', id);
      }
      if (!hasFieldEdits) break;

      // Re-verify whenever the location could have changed, and also on any
      // field edit of a row that was never validated (legacy rows saved
      // before server-side geocoding): that is how such a row becomes usable
      // at checkout again. The merged address is what gets geocoded.
      const verified =
        touchesLocation || !existing.isValidated ? await this.verifyMerged(existing, patch) : null;

      const updated = await repos.update(
        id,
        {
          ...(patch.label !== undefined ? { label: patch.label } : {}),
          ...(patch.line1 !== undefined ? { line1: patch.line1 } : {}),
          ...(patch.line2 !== undefined ? { line2: patch.line2 } : {}),
          ...(patch.city !== undefined ? { city: patch.city } : {}),
          ...(patch.postalCode !== undefined ? { postalCode: patch.postalCode } : {}),
          ...(patch.deliveryInstructions !== undefined
            ? { deliveryInstructions: patch.deliveryInstructions }
            : {}),
          ...(verified !== null
            ? {
                region: verified.region,
                country: verified.country,
                location: toGeoPoint(verified),
              }
            : {}),
        },
        verified !== null ? { validatedAt: this.clock(), ifUnchanged: existing } : undefined,
      );
      if (updated !== null) break;
      // Unverified write that matched nothing: the row is gone (deleted
      // concurrently). A verified one may simply have lost the race.
      if (verified === null) throw new NotFoundError('UserAddress', id);
      if (attempt >= MAX_VERIFIED_UPDATE_ATTEMPTS) {
        throw new ConflictError(
          'ADDRESS_CONCURRENT_UPDATE',
          'This address was changed by another request. Reload it and try again.',
          { addressId: id },
        );
      }
    }

    if (patch.isDefault === true) {
      await repos.setDefault(userId, id);
    }

    const refreshed = await repos.findById(id);
    if (refreshed === null) {
      throw new NotFoundError('UserAddress', id);
    }
    return toResponse(refreshed);
  }

  /**
   * Geocodes the address as it will look after `patch` is applied. When the
   * patch carries no new pin, the row's stored (previously geocoded) point
   * stands in for the client's location, so a street change that moves the
   * address far away is rejected until the client sends the new pin.
   */
  private async verifyMerged(
    existing: UserAddress,
    patch: PatchAddressRequestDto,
  ): Promise<VerifiedDeliveryAddress> {
    const [storedLng, storedLat] = existing.location.coordinates;
    return verifyDeliveryAddress(
      this.geocoder,
      {
        line1: patch.line1 ?? existing.line1,
        line2: patch.line2 !== undefined ? patch.line2 : existing.line2,
        city: patch.city ?? existing.city,
        region: patch.region ?? existing.region,
        postalCode: patch.postalCode ?? existing.postalCode,
        country: patch.country ?? existing.country,
        clientLocation: {
          latitude: patch.latitude ?? storedLat,
          longitude: patch.longitude ?? storedLng,
        },
      },
      this.verification,
    );
  }

  async remove(userId: string, id: string): Promise<void> {
    const repos = this.reposFor(this.db).userAddresses;
    // Same ownership pre-flight as update: a cross-user, missing, or
    // already-deleted row is indistinguishable (all 404). Without this an
    // attacker could probe address existence by delete-status code.
    const existing = await repos.findById(id);
    if (existing?.userId !== userId || existing.deletedAt !== null) {
      throw new NotFoundError('UserAddress', id);
    }

    // softDelete clears `is_default` as part of the same write, so deleting
    // the current default never violates the one-default partial unique
    // index. The user is left with no default until they promote another —
    // checkout's address picker handles that explicitly; we do not silently
    // auto-promote a different row (that would be a surprising mutation).
    await repos.softDelete(id);
  }
}

function toGeoPoint(verified: VerifiedDeliveryAddress): UserAddress['location'] {
  return {
    type: 'Point',
    coordinates: [verified.location.longitude, verified.location.latitude],
  };
}

function toResponse(row: UserAddress): UserAddressResponse {
  const [longitude, latitude] = row.location.coordinates;
  return {
    id: row.id,
    label: row.label,
    line1: row.line1,
    line2: row.line2,
    city: row.city,
    region: row.region,
    postalCode: row.postalCode,
    country: row.country,
    location: { latitude, longitude },
    isDefault: row.isDefault,
    isValidated: row.isValidated,
    validatedAt: row.validatedAt?.toISOString() ?? null,
    deliveryInstructions: row.deliveryInstructions,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
