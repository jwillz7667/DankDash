/**
 * Unit tests for the geocoding module (audit H-2): the Google provider's
 * response mapping and fail-closed error handling, the deterministic fake,
 * the boot-time provider selection, and the distance helper.
 */
import { ConfigError, ExternalServiceError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { haversineMeters, normalizeRegion } from './address-verification.js';
import { FakeGeocodingService, stateForZip } from './fake-geocoding.service.js';
import { createGeocodingService } from './geocoding.module.js';
import { GoogleGeocodingService, type FetchLike } from './google-geocoding.service.js';
import type { GeocodeQuery } from './geocoding.types.js';

const QUERY: GeocodeQuery = {
  line1: '100 Nicollet Mall',
  line2: 'Apt 4',
  city: 'Minneapolis',
  region: 'MN',
  postalCode: '55401',
  country: 'US',
  clientLocation: { latitude: 44.97, longitude: -93.27 },
};

function jsonFetch(body: unknown, status = 200): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetch: FetchLike = (input) => {
    urls.push(input);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { fetch, urls };
}

const OK_BODY = {
  status: 'OK',
  results: [
    {
      address_components: [
        { short_name: '100', types: ['street_number'] },
        { short_name: 'mn', types: ['administrative_area_level_1', 'political'] },
        { short_name: 'US', types: ['country', 'political'] },
      ],
      geometry: { location: { lat: 44.9781, lng: -93.2701 }, location_type: 'ROOFTOP' },
    },
  ],
};

describe('GoogleGeocodingService', () => {
  it('maps the first result to location, state, country and precision', async () => {
    const { fetch, urls } = jsonFetch(OK_BODY);
    const google = new GoogleGeocodingService({ apiKey: 'k', fetch });

    const result = await google.geocode(QUERY);

    expect(result).toEqual({
      location: { latitude: 44.9781, longitude: -93.2701 },
      countryCode: 'US',
      stateCode: 'MN',
      precision: 'rooftop',
    });
    const url = new URL(urls[0] ?? '');
    expect(url.searchParams.get('address')).toBe('100 Nicollet Mall, Minneapolis, MN 55401, US');
    expect(url.searchParams.get('key')).toBe('k');
  });

  it('returns null components when Google omits them', async () => {
    const { fetch } = jsonFetch({
      status: 'OK',
      results: [
        {
          address_components: [],
          geometry: { location: { lat: 1, lng: 2 }, location_type: 'APPROXIMATE' },
        },
      ],
    });
    const result = await new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY);
    expect(result).toMatchObject({ countryCode: null, stateCode: null, precision: 'approximate' });
  });

  it('downgrades a partial match to approximate whatever its location type', async () => {
    const [result] = OK_BODY.results;
    const { fetch } = jsonFetch({ status: 'OK', results: [{ ...result, partial_match: true }] });
    expect(await new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY)).toMatchObject({
      precision: 'approximate',
    });
  });

  it('keeps precision for an explicit partial_match of false', async () => {
    const [result] = OK_BODY.results;
    const { fetch } = jsonFetch({ status: 'OK', results: [{ ...result, partial_match: false }] });
    expect(await new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY)).toMatchObject({
      precision: 'rooftop',
    });
  });

  it('treats a GEOMETRIC_CENTER without a street number (route or area centroid) as approximate', async () => {
    const { fetch } = jsonFetch({
      status: 'OK',
      results: [
        {
          address_components: [
            { short_name: 'Nicollet Mall', types: ['route'] },
            { short_name: 'MN', types: ['administrative_area_level_1'] },
            { short_name: 'US', types: ['country'] },
          ],
          geometry: { location: { lat: 44.97, lng: -93.27 }, location_type: 'GEOMETRIC_CENTER' },
        },
      ],
    });
    expect(await new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY)).toMatchObject({
      precision: 'approximate',
    });
  });

  it('keeps geometric_center precision when the result is a numbered building', async () => {
    const [result] = OK_BODY.results;
    if (result === undefined) throw new TypeError('fixture');
    const { fetch } = jsonFetch({
      status: 'OK',
      results: [{ ...result, geometry: { ...result.geometry, location_type: 'GEOMETRIC_CENTER' } }],
    });
    expect(await new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY)).toMatchObject({
      precision: 'geometric_center',
    });
  });

  it('returns null on ZERO_RESULTS and on an OK with no results', async () => {
    const zero = jsonFetch({ status: 'ZERO_RESULTS', results: [] });
    expect(
      await new GoogleGeocodingService({ apiKey: 'k', fetch: zero.fetch }).geocode(QUERY),
    ).toBeNull();
    const empty = jsonFetch({ status: 'OK', results: [] });
    expect(
      await new GoogleGeocodingService({ apiKey: 'k', fetch: empty.fetch }).geocode(QUERY),
    ).toBeNull();
  });

  it.each(['OVER_QUERY_LIMIT', 'REQUEST_DENIED', 'INVALID_REQUEST', 'UNKNOWN_ERROR'])(
    'fails closed on status %s',
    async (status) => {
      const { fetch } = jsonFetch({ status, results: [] });
      await expect(
        new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY),
      ).rejects.toBeInstanceOf(ExternalServiceError);
    },
  );

  it('fails closed on a non-2xx response', async () => {
    const { fetch } = jsonFetch({ error: 'boom' }, 503);
    await expect(
      new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY),
    ).rejects.toMatchObject({ code: 'EXTERNAL_SERVICE_ERROR', details: { httpStatus: 503 } });
  });

  it('fails closed on a transport error', async () => {
    const fetch: FetchLike = () => Promise.reject(new TypeError('socket hang up'));
    await expect(
      new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY),
    ).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it('fails closed on a non-JSON body', async () => {
    const fetch: FetchLike = () => Promise.resolve(new Response('<html>', { status: 200 }));
    await expect(
      new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY),
    ).rejects.toBeInstanceOf(ExternalServiceError);
  });

  it('fails closed on a malformed body', async () => {
    const { fetch } = jsonFetch({ status: 'OK', results: [{ geometry: {} }] });
    await expect(
      new GoogleGeocodingService({ apiKey: 'k', fetch }).geocode(QUERY),
    ).rejects.toBeInstanceOf(ExternalServiceError);
  });
});

describe('FakeGeocodingService', () => {
  it('derives the state from the ZIP and echoes the client pin', async () => {
    const fake = new FakeGeocodingService();
    expect(await fake.geocode(QUERY)).toEqual({
      location: QUERY.clientLocation,
      countryCode: 'US',
      stateCode: 'MN',
      precision: 'rooftop',
    });
    expect(fake.calls).toHaveLength(1);
  });

  it('returns null for a ZIP outside the known ranges', async () => {
    expect(await new FakeGeocodingService().geocode({ ...QUERY, postalCode: '90210' })).toBeNull();
  });

  it('prefers a registered fixture (including a "no match" fixture) and can be cleared', async () => {
    const fake = new FakeGeocodingService();
    fake.register({ line1: '100 NICOLLET MALL', postalCode: '55401', result: null });
    expect(await fake.geocode(QUERY)).toBeNull();
    fake.clear();
    expect(fake.calls).toEqual([]);
    expect(await fake.geocode(QUERY)).not.toBeNull();
  });

  it.each([
    ['55401', 'MN'],
    ['56763', 'MN'],
    ['54016', 'WI'],
    ['51501', 'IA'],
    ['57104', 'SD'],
    ['58102', 'ND'],
    ['55401-1234', 'MN'],
    ['abcde', null],
    ['60601', null],
  ])('stateForZip(%s) = %s', (zip, state) => {
    expect(stateForZip(zip)).toBe(state);
  });
});

describe('createGeocodingService', () => {
  it('builds the google provider when a key is configured', () => {
    expect(
      createGeocodingService({ nodeEnv: 'production', provider: 'google', googleApiKey: 'k' }),
    ).toBeInstanceOf(GoogleGeocodingService);
  });

  it('refuses the google provider without a key', () => {
    expect(() =>
      createGeocodingService({
        nodeEnv: 'production',
        provider: 'google',
        googleApiKey: undefined,
      }),
    ).toThrow(ConfigError);
  });

  it('refuses the fake provider in production', () => {
    expect(() =>
      createGeocodingService({ nodeEnv: 'production', provider: 'fake', googleApiKey: undefined }),
    ).toThrow(ConfigError);
  });

  it('allows the fake provider outside production', () => {
    expect(
      createGeocodingService({ nodeEnv: 'test', provider: 'fake', googleApiKey: undefined }),
    ).toBeInstanceOf(FakeGeocodingService);
  });
});

describe('address helpers', () => {
  it('haversineMeters measures great-circle distance', () => {
    const a = { latitude: 44.97, longitude: -93.27 };
    expect(haversineMeters(a, a)).toBe(0);
    // 0.01 degrees of latitude is about 1.11 km.
    expect(haversineMeters(a, { latitude: 44.98, longitude: -93.27 })).toBeCloseTo(1112, -1);
  });

  it('normalizeRegion maps Minnesota to MN and upper-cases codes', () => {
    expect(normalizeRegion(' minnesota ')).toBe('MN');
    expect(normalizeRegion('mn')).toBe('MN');
    expect(normalizeRegion('wi')).toBe('WI');
  });
});
