/**
 * Google Geocoding API provider.
 *
 *   GET https://maps.googleapis.com/maps/api/geocode/json?address=...&key=...
 *
 * The request deliberately omits a `components=country:US` filter: we want
 * Google's honest answer for the address as typed, then reject anything that
 * is not in Minnesota ourselves. The unit line (`line2`) is not sent; it does
 * not change the location and frequently degrades the match.
 *
 * Only an exact street-level match counts as precise. A result Google flags
 * `partial_match` (it could not match the whole address and fell back to
 * something nearby, e.g. a misspelled street or a house number that does not
 * exist) and a `GEOMETRIC_CENTER` result without a `street_number` component
 * (the centroid of a route or an area, not a house) are both reported as
 * `approximate`, which the verifier rejects with `ADDRESS_IMPRECISE`.
 *
 * Failure modes are typed and fail closed:
 *   - `ZERO_RESULTS`                     → `null` (caller rejects the address)
 *   - quota / denied / invalid / unknown → ExternalServiceError (502)
 *   - transport error or timeout         → ExternalServiceError (502)
 *   - response that fails schema checks  → ExternalServiceError (502)
 *
 * The address and API key are never logged.
 */
import { ExternalServiceError } from '@dankdash/types';
import { z } from 'zod';
import type {
  GeocodePrecision,
  GeocodeQuery,
  GeocodeResult,
  GeocodingService,
} from './geocoding.types.js';

const DEFAULT_BASE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const DEFAULT_TIMEOUT_MS = 5_000;
const SERVICE_NAME = 'google-geocoding';

const AddressComponentSchema = z.object({
  short_name: z.string(),
  types: z.array(z.string()),
});

const ResultSchema = z.object({
  address_components: z.array(AddressComponentSchema),
  partial_match: z.boolean().optional(),
  geometry: z.object({
    location: z.object({ lat: z.number(), lng: z.number() }),
    location_type: z.enum(['ROOFTOP', 'RANGE_INTERPOLATED', 'GEOMETRIC_CENTER', 'APPROXIMATE']),
  }),
});

const ResponseSchema = z.object({
  status: z.string(),
  results: z.array(ResultSchema).default([]),
});

type GoogleResult = z.infer<typeof ResultSchema>;

const PRECISION: Readonly<Record<GoogleResult['geometry']['location_type'], GeocodePrecision>> = {
  ROOFTOP: 'rooftop',
  RANGE_INTERPOLATED: 'range_interpolated',
  GEOMETRIC_CENTER: 'geometric_center',
  APPROXIMATE: 'approximate',
};

export type FetchLike = (
  input: string,
  init: { readonly signal: AbortSignal },
) => Promise<Response>;

export interface GoogleGeocodingConfig {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  /** Test seam; defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
}

export class GoogleGeocodingService implements GeocodingService {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(config: GoogleGeocodingConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetch ?? ((input, init): Promise<Response> => fetch(input, init));
  }

  async geocode(query: GeocodeQuery): Promise<GeocodeResult | null> {
    const address = `${query.line1}, ${query.city}, ${query.region} ${query.postalCode}, ${query.country}`;
    const url = `${this.baseUrl}?${new URLSearchParams({ address, key: this.apiKey }).toString()}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw new ExternalServiceError(SERVICE_NAME, 'Geocoding request failed', {}, err);
    }
    if (!response.ok) {
      throw new ExternalServiceError(
        SERVICE_NAME,
        `Geocoding returned HTTP ${String(response.status)}`,
        {
          httpStatus: response.status,
        },
      );
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch (err) {
      throw new ExternalServiceError(SERVICE_NAME, 'Geocoding response was not JSON', {}, err);
    }
    const parsed = ResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new ExternalServiceError(SERVICE_NAME, 'Geocoding response failed validation', {
        issues: parsed.error.issues.map((issue) => issue.path.join('.')),
      });
    }

    const { status, results } = parsed.data;
    if (status === 'ZERO_RESULTS') return null;
    if (status !== 'OK') {
      throw new ExternalServiceError(SERVICE_NAME, `Geocoding status ${status}`, { status });
    }
    const first = results[0];
    if (first === undefined) return null;
    return {
      location: { latitude: first.geometry.location.lat, longitude: first.geometry.location.lng },
      countryCode: componentShortName(first, 'country'),
      stateCode: componentShortName(first, 'administrative_area_level_1'),
      precision: precisionOf(first),
    };
  }
}

/**
 * Street-level precision only for a full match. A partial match, or a
 * geometric centre that is not a house (no `street_number`), is a guess at a
 * nearby place and must not be stored as a verified delivery point.
 */
function precisionOf(result: GoogleResult): GeocodePrecision {
  if (result.partial_match === true) return 'approximate';
  const type = result.geometry.location_type;
  if (type === 'GEOMETRIC_CENTER' && componentShortName(result, 'street_number') === null) {
    return 'approximate';
  }
  return PRECISION[type];
}

function componentShortName(result: GoogleResult, type: string): string | null {
  const component = result.address_components.find((c) => c.types.includes(type));
  return component === undefined ? null : component.short_name.toUpperCase();
}
