/**
 * Unit tests for AddressesService.
 *
 * The service composes a single repository (`UserAddressesRepository`).
 * The fake records every call + tracks `setDefault` invocations so the
 * test can assert the canonical singleton-flip path is used rather than
 * an inline `is_default: true` write. The scoped-repos factory is the
 * seam: the rig hands the service a closure returning the same fake
 * every call, matching the production path that builds tx-bound repos.
 *
 * Coverage focus:
 *   - listForUser: response shape mapping (GeoPoint → {latitude, longitude},
 *     ISO timestamps, null surfacing)
 *   - create: forwards lat/lng to GeoPoint, never sets `isDefault: true`
 *     inline (singleton flip goes through repo.setDefault)
 *   - create + setAsDefault: setDefault called exactly once
 *   - update: partial patch only forwards provided fields; absent fields
 *     are NOT spread into the repo payload (no clobbering with undefined)
 *   - update: lat+lng move together as a GeoPoint
 *   - update: cross-user / deleted / non-existent → NotFoundError
 *     (same response shape so a probe cannot distinguish ownership-fail
 *     from existence-fail)
 *   - update + isDefault: routes through setDefault
 *   - update with field edits + isDefault: both happen
 */
import { ExternalServiceError, NotFoundError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { AddressValidationError } from '../geocoding/address-verification.js';
import { FakeGeocodingService } from '../geocoding/fake-geocoding.service.js';
import { AddressesService, type AddressesScopedRepos } from './addresses.service.js';
import type { GeocodeResult, GeocodingService } from '../geocoding/geocoding.types.js';
import type {
  AddressVerificationStamp,
  CreateUserAddressInput,
  Database,
  UpdateUserAddressPatch,
  UserAddress,
  UserAddressesRepository,
} from '@dankdash/db';

const USER_ID = '01935f3d-0000-7000-8000-000000000001';
const OTHER_USER_ID = '01935f3d-0000-7000-8000-0000000000ff';
const ADDRESS_ID = '01935f3d-0000-7000-8000-000000000020';
const ADDRESS_ID_2 = '01935f3d-0000-7000-8000-000000000021';

const FAKE_DB = {} as Database;

function makeAddress(overrides: Partial<UserAddress> = {}): UserAddress {
  const at = new Date('2026-05-15T18:00:00.000Z');
  return {
    id: ADDRESS_ID,
    userId: USER_ID,
    label: 'Home',
    line1: '100 Nicollet Mall',
    line2: null,
    city: 'Minneapolis',
    region: 'MN',
    postalCode: '55401',
    country: 'US',
    location: { type: 'Point', coordinates: [-93.27, 44.97] },
    isDefault: false,
    isValidated: false,
    validatedAt: null,
    deliveryInstructions: null,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    ...overrides,
  };
}

class FakeUserAddressesRepo implements Pick<
  UserAddressesRepository,
  'findById' | 'listForUser' | 'create' | 'update' | 'setDefault' | 'softDelete'
> {
  public listResponse: readonly UserAddress[] = [];
  public createResponse: UserAddress = makeAddress();
  public updateResponse: UserAddress | null = makeAddress();
  /** Consumed first, one per call, to simulate conditional-write misses. */
  public updateResults: (UserAddress | null)[] = [];
  /** Runs after each `update` call (lets a test land a concurrent edit). */
  public onUpdate: () => void = () => undefined;
  /** id → row. `findById` consults this first so post-mutation refreshes
   * return the row produced by the most recent setter. */
  public byId = new Map<string, UserAddress>();

  public createCalls: CreateUserAddressInput[] = [];
  public updateCalls: {
    id: string;
    patch: UpdateUserAddressPatch;
    verification: AddressVerificationStamp | undefined;
  }[] = [];
  public setDefaultCalls: { userId: string; addressId: string }[] = [];
  public softDeleteCalls: string[] = [];

  findById = (id: string): Promise<UserAddress | null> => {
    return Promise.resolve(this.byId.get(id) ?? null);
  };

  listForUser = (_userId: string): Promise<readonly UserAddress[]> => {
    return Promise.resolve(this.listResponse);
  };

  create = (input: CreateUserAddressInput): Promise<UserAddress> => {
    this.createCalls.push(input);
    this.byId.set(this.createResponse.id, this.createResponse);
    return Promise.resolve(this.createResponse);
  };

  update = (
    id: string,
    patch: UpdateUserAddressPatch,
    verification?: AddressVerificationStamp,
  ): Promise<UserAddress | null> => {
    this.updateCalls.push({ id, patch, verification });
    if (this.updateResults.length > 0) {
      const next = this.updateResults.shift() ?? null;
      this.onUpdate();
      if (next !== null) this.byId.set(id, next);
      return Promise.resolve(next);
    }
    if (this.updateResponse !== null) this.byId.set(id, this.updateResponse);
    return Promise.resolve(this.updateResponse);
  };

  setDefault = (userId: string, addressId: string): Promise<void> => {
    this.setDefaultCalls.push({ userId, addressId });
    return Promise.resolve();
  };

  softDelete = (id: string): Promise<void> => {
    this.softDeleteCalls.push(id);
    return Promise.resolve();
  };
}

const NOW = new Date('2026-12-02T18:00:00.000Z');

function makeService(geocoder: GeocodingService = new FakeGeocodingService()): {
  service: AddressesService;
  repo: FakeUserAddressesRepo;
} {
  const repo = new FakeUserAddressesRepo();
  const scoped: AddressesScopedRepos = {
    userAddresses: repo as unknown as UserAddressesRepository,
  };
  const service = new AddressesService(
    FAKE_DB,
    () => scoped,
    geocoder,
    { maxDriftMeters: 300 },
    () => NOW,
  );
  return { service, repo };
}

const NICOLLET = {
  line1: '100 Nicollet Mall',
  city: 'Minneapolis',
  region: 'MN',
  postalCode: '55401',
  country: 'US',
  latitude: 44.97,
  longitude: -93.27,
} as const;

function geocoded(overrides: Partial<GeocodeResult> = {}): GeocodeResult {
  return {
    location: { latitude: 44.9701, longitude: -93.2701 },
    countryCode: 'US',
    stateCode: 'MN',
    precision: 'rooftop',
    ...overrides,
  };
}

describe('AddressesService.listForUser', () => {
  it('maps repo rows to wire shape — GeoPoint flattens to {latitude, longitude}', async () => {
    const { service, repo } = makeService();
    repo.listResponse = [
      makeAddress({
        id: ADDRESS_ID,
        isDefault: true,
        location: { type: 'Point', coordinates: [-93.265, 44.978] },
      }),
      makeAddress({
        id: ADDRESS_ID_2,
        label: 'Office',
        location: { type: 'Point', coordinates: [-93.27, 44.973] },
      }),
    ];

    const result = await service.listForUser(USER_ID);

    expect(result.addresses).toHaveLength(2);
    expect(result.addresses[0]?.location).toEqual({ latitude: 44.978, longitude: -93.265 });
    expect(result.addresses[0]?.isDefault).toBe(true);
    expect(result.addresses[1]?.label).toBe('Office');
    expect(result.addresses[0]?.createdAt).toBe('2026-05-15T18:00:00.000Z');
  });

  it('surfaces nullable fields as null (not undefined) so JSON serializes them', async () => {
    const { service, repo } = makeService();
    repo.listResponse = [
      makeAddress({
        label: null,
        line2: null,
        validatedAt: null,
        deliveryInstructions: null,
      }),
    ];

    const result = await service.listForUser(USER_ID);

    expect(result.addresses[0]?.label).toBeNull();
    expect(result.addresses[0]?.line2).toBeNull();
    expect(result.addresses[0]?.validatedAt).toBeNull();
    expect(result.addresses[0]?.deliveryInstructions).toBeNull();
  });

  it('serializes validatedAt to ISO string when present', async () => {
    const { service, repo } = makeService();
    repo.listResponse = [makeAddress({ validatedAt: new Date('2026-05-15T19:30:00.000Z') })];

    const result = await service.listForUser(USER_ID);

    expect(result.addresses[0]?.validatedAt).toBe('2026-05-15T19:30:00.000Z');
  });
});

describe('AddressesService.create', () => {
  it('forwards lat/lng as a GeoPoint with [longitude, latitude] order', async () => {
    const { service, repo } = makeService();
    repo.createResponse = makeAddress({
      location: { type: 'Point', coordinates: [-93.27, 44.97] },
    });

    await service.create(USER_ID, {
      label: 'Home',
      line1: '100 Nicollet Mall',
      city: 'Minneapolis',
      region: 'MN',
      postalCode: '55401',
      country: 'US',
      latitude: 44.97,
      longitude: -93.27,
    });

    expect(repo.createCalls).toHaveLength(1);
    expect(repo.createCalls[0]?.location).toEqual({
      type: 'Point',
      coordinates: [-93.27, 44.97],
    });
  });

  it('never sets isDefault: true inline — singleton flip goes through repo.setDefault', async () => {
    const { service, repo } = makeService();
    repo.createResponse = makeAddress();

    await service.create(USER_ID, {
      label: 'Home',
      line1: '100 Nicollet Mall',
      city: 'Minneapolis',
      region: 'MN',
      postalCode: '55401',
      country: 'US',
      latitude: 44.97,
      longitude: -93.27,
      setAsDefault: true,
    });

    expect(repo.createCalls[0]?.isDefault).toBe(false);
    expect(repo.setDefaultCalls).toEqual([{ userId: USER_ID, addressId: ADDRESS_ID }]);
  });

  it('does NOT call setDefault when setAsDefault is absent', async () => {
    const { service, repo } = makeService();

    await service.create(USER_ID, {
      label: 'Home',
      line1: '100 Nicollet Mall',
      city: 'Minneapolis',
      region: 'MN',
      postalCode: '55401',
      country: 'US',
      latitude: 44.97,
      longitude: -93.27,
    });

    expect(repo.setDefaultCalls).toEqual([]);
  });

  it('normalizes absent optional fields to null on the wire envelope', async () => {
    const { service, repo } = makeService();
    repo.createResponse = makeAddress({
      label: null,
      line2: null,
      deliveryInstructions: null,
    });

    await service.create(USER_ID, {
      line1: '100 Nicollet Mall',
      city: 'Minneapolis',
      region: 'MN',
      postalCode: '55401',
      country: 'US',
      latitude: 44.97,
      longitude: -93.27,
    });

    expect(repo.createCalls[0]?.label).toBeNull();
    expect(repo.createCalls[0]?.line2).toBeNull();
    expect(repo.createCalls[0]?.deliveryInstructions).toBeNull();
  });

  it('returns the post-refresh row so setDefault changes are reflected', async () => {
    const { service, repo } = makeService();
    repo.createResponse = makeAddress({ isDefault: false });
    // Simulate setDefault flipping isDefault=true; the second findById in
    // the service should see the updated row.
    const promotedRow = makeAddress({ isDefault: true });
    repo.byId.set(ADDRESS_ID, promotedRow);
    repo.setDefault = (userId, addressId) => {
      repo.setDefaultCalls.push({ userId, addressId });
      repo.byId.set(addressId, promotedRow);
      return Promise.resolve();
    };

    const result = await service.create(USER_ID, {
      line1: '100 Nicollet Mall',
      city: 'Minneapolis',
      region: 'MN',
      postalCode: '55401',
      country: 'US',
      latitude: 44.97,
      longitude: -93.27,
      setAsDefault: true,
    });

    expect(result.isDefault).toBe(true);
  });
});

describe('AddressesService.update', () => {
  it('forwards only provided fields — absent fields are NOT spread as undefined', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));
    repo.updateResponse = makeAddress({ label: 'Renamed' });

    await service.update(USER_ID, ADDRESS_ID, { label: 'Renamed' });

    expect(repo.updateCalls).toHaveLength(1);
    expect(repo.updateCalls[0]?.patch).toEqual({ label: 'Renamed' });
    // Belt-and-suspenders: the keys actually present on the payload
    // exclude every untouched field. Object.keys excludes undefined-spread
    // sentinels, so this guards against a regression that accidentally
    // forwards `undefined` values.
    expect(Object.keys(repo.updateCalls[0]?.patch ?? {})).toEqual(['label']);
  });

  it('moves lat + lng together as a GeoPoint with [longitude, latitude] order', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress());
    repo.updateResponse = makeAddress();

    await service.update(USER_ID, ADDRESS_ID, {
      latitude: 44.985,
      longitude: -93.275,
    });

    expect(repo.updateCalls[0]?.patch.location).toEqual({
      type: 'Point',
      coordinates: [-93.275, 44.985],
    });
  });

  it('routes isDefault: true to repo.setDefault and does not call repo.update', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress());

    await service.update(USER_ID, ADDRESS_ID, { isDefault: true });

    expect(repo.updateCalls).toEqual([]);
    expect(repo.setDefaultCalls).toEqual([{ userId: USER_ID, addressId: ADDRESS_ID }]);
  });

  it('does both repo.update and repo.setDefault when patch carries both', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));
    repo.updateResponse = makeAddress({ label: 'Renamed' });

    await service.update(USER_ID, ADDRESS_ID, { label: 'Renamed', isDefault: true });

    expect(repo.updateCalls).toHaveLength(1);
    expect(repo.updateCalls[0]?.patch).toEqual({ label: 'Renamed' });
    expect(repo.setDefaultCalls).toEqual([{ userId: USER_ID, addressId: ADDRESS_ID }]);
  });

  it('throws NotFoundError when the address belongs to a different user', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ userId: OTHER_USER_ID }));

    await expect(service.update(USER_ID, ADDRESS_ID, { label: 'Renamed' })).rejects.toThrow(
      NotFoundError,
    );
    expect(repo.updateCalls).toEqual([]);
    expect(repo.setDefaultCalls).toEqual([]);
  });

  it('throws NotFoundError when the address is soft-deleted', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ deletedAt: new Date('2026-05-14T00:00:00.000Z') }));

    await expect(service.update(USER_ID, ADDRESS_ID, { label: 'Renamed' })).rejects.toThrow(
      NotFoundError,
    );
  });

  it('throws NotFoundError when the address does not exist', async () => {
    const { service } = makeService();

    await expect(service.update(USER_ID, ADDRESS_ID, { label: 'Renamed' })).rejects.toThrow(
      NotFoundError,
    );
  });

  it('returns the post-update row so the wire envelope reflects the new values', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress());
    const updated = makeAddress({ label: 'Renamed', city: 'Saint Paul' });
    repo.updateResponse = updated;

    const result = await service.update(USER_ID, ADDRESS_ID, {
      label: 'Renamed',
      city: 'Saint Paul',
    });

    expect(result.label).toBe('Renamed');
    expect(result.city).toBe('Saint Paul');
  });
});

describe('AddressesService server-side geocoding (H-2)', () => {
  it('stores the GEOCODED location, not the client pin, and marks the row validated', async () => {
    const geocoder = new FakeGeocodingService([
      { line1: NICOLLET.line1, postalCode: NICOLLET.postalCode, result: geocoded() },
    ]);
    const { service, repo } = makeService(geocoder);

    await service.create(USER_ID, NICOLLET);

    expect(repo.createCalls[0]?.location).toEqual({
      type: 'Point',
      coordinates: [-93.2701, 44.9701],
    });
    expect(repo.createCalls[0]?.isValidated).toBe(true);
    expect(repo.createCalls[0]?.validatedAt).toEqual(NOW);
    expect(geocoder.calls[0]?.clientLocation).toEqual({ latitude: 44.97, longitude: -93.27 });
  });

  it('rejects a Hudson, WI street address submitted with Twin Cities coordinates', async () => {
    const geocoder = new FakeGeocodingService([
      {
        line1: '500 2nd St',
        postalCode: '54016',
        result: geocoded({
          location: { latitude: 44.9747, longitude: -92.7568 },
          stateCode: 'WI',
        }),
      },
    ]);
    const { service, repo } = makeService(geocoder);

    const attempt = service.create(USER_ID, {
      ...NICOLLET,
      line1: '500 2nd St',
      city: 'Hudson',
      postalCode: '54016',
    });
    await expect(attempt).rejects.toBeInstanceOf(AddressValidationError);
    await expect(attempt).rejects.toMatchObject({ code: 'ADDRESS_OUT_OF_STATE', statusCode: 422 });
    expect(repo.createCalls).toEqual([]);
  });

  it('rejects a submitted region other than Minnesota before geocoding', async () => {
    const geocoder = new FakeGeocodingService();
    const { service, repo } = makeService(geocoder);

    await expect(service.create(USER_ID, { ...NICOLLET, region: 'WI' })).rejects.toMatchObject({
      code: 'ADDRESS_REGION_NOT_SERVED',
    });
    expect(geocoder.calls).toEqual([]);
    expect(repo.createCalls).toEqual([]);
  });

  it('normalises "Minnesota" to MN', async () => {
    const { service, repo } = makeService();
    await service.create(USER_ID, { ...NICOLLET, region: 'Minnesota' });
    expect(repo.createCalls[0]?.region).toBe('MN');
  });

  it('rejects a non-US country', async () => {
    const { service } = makeService();
    await expect(service.create(USER_ID, { ...NICOLLET, country: 'CA' })).rejects.toMatchObject({
      code: 'ADDRESS_COUNTRY_NOT_SERVED',
    });
  });

  it('rejects when the geocoder places the address outside the US', async () => {
    const geocoder = new FakeGeocodingService([
      {
        line1: NICOLLET.line1,
        postalCode: NICOLLET.postalCode,
        result: geocoded({ countryCode: 'CA' }),
      },
    ]);
    const { service } = makeService(geocoder);
    await expect(service.create(USER_ID, NICOLLET)).rejects.toMatchObject({
      code: 'ADDRESS_COUNTRY_NOT_SERVED',
    });
  });

  it('rejects an address the geocoder cannot find', async () => {
    const geocoder = new FakeGeocodingService([
      { line1: NICOLLET.line1, postalCode: NICOLLET.postalCode, result: null },
    ]);
    const { service } = makeService(geocoder);
    await expect(service.create(USER_ID, NICOLLET)).rejects.toMatchObject({
      code: 'ADDRESS_NOT_GEOCODABLE',
    });
  });

  it('rejects an approximate (ZIP-centroid) match', async () => {
    const geocoder = new FakeGeocodingService([
      {
        line1: NICOLLET.line1,
        postalCode: NICOLLET.postalCode,
        result: geocoded({ precision: 'approximate' }),
      },
    ]);
    const { service } = makeService(geocoder);
    await expect(service.create(USER_ID, NICOLLET)).rejects.toMatchObject({
      code: 'ADDRESS_IMPRECISE',
    });
  });

  it('rejects when the client pin drifts beyond the threshold from the geocode', async () => {
    const geocoder = new FakeGeocodingService([
      {
        line1: NICOLLET.line1,
        postalCode: NICOLLET.postalCode,
        // About 1.1 km north of the submitted pin.
        result: geocoded({ location: { latitude: 44.98, longitude: -93.27 } }),
      },
    ]);
    const { service, repo } = makeService(geocoder);
    await expect(service.create(USER_ID, NICOLLET)).rejects.toMatchObject({
      code: 'ADDRESS_LOCATION_MISMATCH',
    });
    expect(repo.createCalls).toEqual([]);
  });

  it('propagates a geocoder outage and saves nothing (fail closed)', async () => {
    const geocoder: GeocodingService = {
      geocode: () => Promise.reject(new ExternalServiceError('google-geocoding', 'down')),
    };
    const { service, repo } = makeService(geocoder);
    await expect(service.create(USER_ID, NICOLLET)).rejects.toBeInstanceOf(ExternalServiceError);
    expect(repo.createCalls).toEqual([]);
  });

  it('re-verifies on a street edit, using the stored point when no new pin is sent', async () => {
    const geocoder = new FakeGeocodingService([
      {
        line1: '200 Nicollet Mall',
        postalCode: '55401',
        result: geocoded({ location: { latitude: 44.9712, longitude: -93.2712 } }),
      },
    ]);
    const { service, repo } = makeService(geocoder);
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));

    await service.update(USER_ID, ADDRESS_ID, { line1: '200 Nicollet Mall' });

    expect(geocoder.calls[0]?.clientLocation).toEqual({ latitude: 44.97, longitude: -93.27 });
    expect(repo.updateCalls[0]?.patch.location).toEqual({
      type: 'Point',
      coordinates: [-93.2712, 44.9712],
    });
    expect(repo.updateCalls[0]?.verification).toEqual({
      validatedAt: NOW,
      ifUnchanged: expect.objectContaining({ line1: '100 Nicollet Mall', city: 'Minneapolis' }),
    });
  });

  it('re-reads and re-geocodes the new merge when a concurrent edit wins the race', async () => {
    const geocoder = new FakeGeocodingService();
    const { service, repo } = makeService(geocoder);
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));
    // First conditional write loses: a concurrent PATCH changed the street.
    repo.updateResults = [null];
    repo.onUpdate = () => {
      repo.byId.set(
        ADDRESS_ID,
        makeAddress({ line1: '300 Nicollet Mall', isValidated: false, validatedAt: null }),
      );
    };

    await service.update(USER_ID, ADDRESS_ID, { city: 'Minneapolis', postalCode: '55402' });

    expect(geocoder.calls.map((c) => c.line1)).toEqual(['100 Nicollet Mall', '300 Nicollet Mall']);
    expect(repo.updateCalls).toHaveLength(2);
    expect(repo.updateCalls[1]?.verification?.ifUnchanged.line1).toBe('300 Nicollet Mall');
  });

  it('gives up with 409 after repeated lost races and never stamps an unverified merge', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));
    repo.updateResults = [null, null, null];

    await expect(
      service.update(USER_ID, ADDRESS_ID, { line1: '200 Nicollet Mall' }),
    ).rejects.toMatchObject({ code: 'ADDRESS_CONCURRENT_UPDATE', statusCode: 409 });
    expect(repo.updateCalls).toHaveLength(3);
  });

  it('404s when an unverified edit matches nothing (row deleted concurrently)', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));
    repo.updateResults = [null];

    await expect(service.update(USER_ID, ADDRESS_ID, { label: 'Work' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(repo.updateCalls).toHaveLength(1);
  });

  it('rejects a PATCH that moves the street out of state', async () => {
    const geocoder = new FakeGeocodingService();
    const { service, repo } = makeService(geocoder);
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));

    await expect(
      service.update(USER_ID, ADDRESS_ID, { city: 'Hudson', postalCode: '54016' }),
    ).rejects.toMatchObject({ code: 'ADDRESS_OUT_OF_STATE' });
    expect(repo.updateCalls).toEqual([]);
  });

  it('validates a legacy (never validated) row on any field edit', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: false }));

    await service.update(USER_ID, ADDRESS_ID, { label: 'Home' });

    expect(repo.updateCalls[0]?.verification).toEqual({
      validatedAt: NOW,
      ifUnchanged: expect.objectContaining({ line1: '100 Nicollet Mall' }),
    });
    expect(repo.updateCalls[0]?.patch.region).toBe('MN');
  });

  it('does not geocode a label-only edit of a validated row', async () => {
    const geocoder = new FakeGeocodingService();
    const { service, repo } = makeService(geocoder);
    repo.byId.set(ADDRESS_ID, makeAddress({ isValidated: true, validatedAt: NOW }));

    await service.update(USER_ID, ADDRESS_ID, { label: 'Work', line2: 'Suite 4' });

    expect(geocoder.calls).toEqual([]);
    expect(repo.updateCalls[0]?.verification).toBeUndefined();
  });
});

describe('AddressesService.remove', () => {
  it('soft-deletes a row the caller owns', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress());

    await service.remove(USER_ID, ADDRESS_ID);

    expect(repo.softDeleteCalls).toEqual([ADDRESS_ID]);
  });

  it('throws NotFoundError when the address belongs to a different user', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ userId: OTHER_USER_ID }));

    await expect(service.remove(USER_ID, ADDRESS_ID)).rejects.toThrow(NotFoundError);
    expect(repo.softDeleteCalls).toEqual([]);
  });

  it('throws NotFoundError when the address is already soft-deleted', async () => {
    const { service, repo } = makeService();
    repo.byId.set(ADDRESS_ID, makeAddress({ deletedAt: new Date('2026-05-14T00:00:00.000Z') }));

    await expect(service.remove(USER_ID, ADDRESS_ID)).rejects.toThrow(NotFoundError);
    expect(repo.softDeleteCalls).toEqual([]);
  });

  it('throws NotFoundError when the address does not exist', async () => {
    const { service, repo } = makeService();

    await expect(service.remove(USER_ID, ADDRESS_ID)).rejects.toThrow(NotFoundError);
    expect(repo.softDeleteCalls).toEqual([]);
  });
});
