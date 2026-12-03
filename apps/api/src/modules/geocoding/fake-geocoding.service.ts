/**
 * Deterministic geocoder for local development and tests.
 *
 * Resolution order:
 *   1. An exact fixture registered for the address (tests use this to pin a
 *      location, a state, a precision, or a "no match").
 *   2. Otherwise the state is derived from the ZIP code's 3-digit prefix
 *      (USPS ranges for Minnesota and its neighbours) and the location is the
 *      client's own coordinates. A ZIP outside the known ranges is "no match".
 *
 * Because rule 2 trusts the client's coordinates it is NOT an interstate
 * guard: the geocoding module refuses to construct this class when
 * NODE_ENV=production, and env-check flags `GEOCODING_PROVIDER=fake`.
 */
import type {
  GeoCoordinate,
  GeocodeQuery,
  GeocodeResult,
  GeocodingService,
} from './geocoding.types.js';

interface ZipRange {
  readonly from: number;
  readonly to: number;
  readonly state: string;
}

/** 3-digit ZIP prefixes (USPS) for Minnesota and the bordering states. */
const ZIP3_STATE_RANGES: readonly ZipRange[] = [
  { from: 500, to: 528, state: 'IA' },
  { from: 530, to: 549, state: 'WI' },
  { from: 550, to: 567, state: 'MN' },
  { from: 570, to: 577, state: 'SD' },
  { from: 580, to: 588, state: 'ND' },
];

export function stateForZip(postalCode: string): string | null {
  const match = /^(\d{3})\d{2}(?:-\d{4})?$/.exec(postalCode.trim());
  if (match?.[1] === undefined) return null;
  const prefix = Number(match[1]);
  return ZIP3_STATE_RANGES.find((r) => prefix >= r.from && prefix <= r.to)?.state ?? null;
}

export function fakeGeocodeKey(query: Pick<GeocodeQuery, 'line1' | 'postalCode'>): string {
  return `${query.line1.trim().toLowerCase()}|${query.postalCode.trim()}`;
}

export interface FakeGeocodeFixture {
  readonly line1: string;
  readonly postalCode: string;
  /** `null` = the provider finds no match for this address. */
  readonly result: GeocodeResult | null;
}

export class FakeGeocodingService implements GeocodingService {
  private readonly fixtures = new Map<string, GeocodeResult | null>();
  /** Every query received, for test assertions. */
  public readonly calls: GeocodeQuery[] = [];

  constructor(fixtures: readonly FakeGeocodeFixture[] = []) {
    for (const fixture of fixtures) this.register(fixture);
  }

  register(fixture: FakeGeocodeFixture): void {
    this.fixtures.set(fakeGeocodeKey(fixture), fixture.result);
  }

  clear(): void {
    this.fixtures.clear();
    this.calls.length = 0;
  }

  geocode(query: GeocodeQuery): Promise<GeocodeResult | null> {
    this.calls.push(query);
    const key = fakeGeocodeKey(query);
    if (this.fixtures.has(key)) {
      return Promise.resolve(this.fixtures.get(key) ?? null);
    }
    const state = stateForZip(query.postalCode);
    if (state === null) return Promise.resolve(null);
    const location: GeoCoordinate = {
      latitude: query.clientLocation.latitude,
      longitude: query.clientLocation.longitude,
    };
    return Promise.resolve({
      location,
      countryCode: query.country.trim().toUpperCase(),
      stateCode: state,
      precision: 'rooftop',
    });
  }
}
