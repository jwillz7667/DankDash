/**
 * /v1/addresses — server-side geocoding (audit H-2) against real Postgres.
 *
 * The geocoder is the deterministic fake, overridden with fixtures so each
 * case pins what "Google" answers. Covers: the stored location is the
 * geocoded point (not the client's pin) and the row is validated; an
 * interstate street address with Twin Cities coordinates is refused and
 * nothing is written; a legacy unvalidated row becomes usable at checkout
 * after a PATCH.
 */
import { stableUuid } from '@dankdash/db';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeGeocodingService } from '../../src/modules/geocoding/fake-geocoding.service.js';
import { GEOCODING_SERVICE } from '../../src/modules/geocoding/geocoding.types.js';
import { buildTestApp } from '../helpers/build-app.js';
import { SEED_IDS, bearer, getPool, resetRateLimit, seedFixtures, signTokenFor } from './setup.js';

const ALICE_ADDRESS_ID = stableUuid('address', 'addr-alice-home');

interface AddressBody {
  readonly id: string;
  readonly region: string;
  readonly location: { readonly latitude: number; readonly longitude: number };
  readonly isValidated: boolean;
  readonly validatedAt: string | null;
}

interface ErrorBody {
  readonly error: { readonly code: string };
}

describe('/v1/addresses — server-side geocoding', () => {
  let app: NestFastifyApplication;
  const geocoder = new FakeGeocodingService();

  beforeAll(async () => {
    app = await buildTestApp({ overrides: [{ token: GEOCODING_SERVICE, value: geocoder }] });
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await seedFixtures();
    resetRateLimit(app);
    geocoder.clear();
  });

  function token(): string {
    return signTokenFor(app, { userId: SEED_IDS.user.customer1, role: 'customer' });
  }

  it('stores the geocoded location and marks the address validated', async () => {
    geocoder.register({
      line1: '100 Nicollet Mall',
      postalCode: '55401',
      result: {
        location: { latitude: 44.9781, longitude: -93.2702 },
        countryCode: 'US',
        stateCode: 'MN',
        precision: 'rooftop',
      },
    });

    const resp = await app.inject({
      method: 'POST',
      url: '/v1/addresses',
      headers: { ...bearer(token()), 'content-type': 'application/json' },
      payload: {
        line1: '100 Nicollet Mall',
        city: 'Minneapolis',
        region: 'Minnesota',
        postalCode: '55401',
        country: 'US',
        latitude: 44.978,
        longitude: -93.27,
      },
    });

    expect(resp.statusCode, resp.body).toBe(201);
    const body = resp.json<AddressBody>();
    expect(body.isValidated).toBe(true);
    expect(body.validatedAt).not.toBeNull();
    expect(body.region).toBe('MN');
    expect(body.location).toEqual({ latitude: 44.9781, longitude: -93.2702 });
  });

  it('refuses a Hudson, WI street address carrying Twin Cities coordinates', async () => {
    geocoder.register({
      line1: '500 2nd St',
      postalCode: '54016',
      result: {
        location: { latitude: 44.9747, longitude: -92.7568 },
        countryCode: 'US',
        stateCode: 'WI',
        precision: 'rooftop',
      },
    });
    const before = await countAddresses();

    const resp = await app.inject({
      method: 'POST',
      url: '/v1/addresses',
      headers: { ...bearer(token()), 'content-type': 'application/json' },
      payload: {
        line1: '500 2nd St',
        city: 'Hudson',
        region: 'MN',
        postalCode: '54016',
        country: 'US',
        latitude: 44.978,
        longitude: -93.265,
      },
    });

    expect(resp.statusCode, resp.body).toBe(422);
    expect(resp.json<ErrorBody>().error.code).toBe('ADDRESS_OUT_OF_STATE');
    expect(await countAddresses()).toBe(before);
  });

  it('re-validates a legacy unvalidated address on PATCH', async () => {
    await getPool().sql.unsafe(
      `UPDATE user_addresses SET is_validated = false, validated_at = NULL WHERE id = $1`,
      [ALICE_ADDRESS_ID],
    );

    const resp = await app.inject({
      method: 'PATCH',
      url: `/v1/addresses/${ALICE_ADDRESS_ID}`,
      headers: { ...bearer(token()), 'content-type': 'application/json' },
      payload: { label: 'Home' },
    });

    expect(resp.statusCode, resp.body).toBe(200);
    expect(resp.json<AddressBody>().isValidated).toBe(true);
  });
});

async function countAddresses(): Promise<number> {
  const rows = await getPool().sql.unsafe<{ n: string }[]>(
    `SELECT COUNT(*)::text AS n FROM user_addresses WHERE user_id = $1`,
    [SEED_IDS.user.customer1],
  );
  return Number(rows[0]?.n);
}
