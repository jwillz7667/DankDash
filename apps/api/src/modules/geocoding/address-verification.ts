/**
 * Server-side delivery-address verification (audit H-2).
 *
 * `verifyDeliveryAddress` geocodes the submitted street address and returns
 * the location the API stores. It rejects (fail closed, typed 422) when:
 *
 *   - the submitted country is not `US`, or the submitted region is not
 *     Minnesota (`MN` / `Minnesota`): DankDash only delivers inside MN;
 *   - the geocoder finds no match;
 *   - the geocoder places the address outside the US or outside MN (this is
 *     the interstate guard: a Hudson, WI street address fails here no matter
 *     which coordinates the client sent);
 *   - the match is only approximate (ZIP/city centroid);
 *   - the client's coordinates are farther than the drift threshold from the
 *     geocoded point, meaning the pin and the street address disagree.
 *
 * A geocoder outage surfaces as the provider's ExternalServiceError (502) and
 * nothing is saved.
 */
import { DomainError, type ErrorDetails } from '@dankdash/types';
import type {
  GeoCoordinate,
  GeocodeQuery,
  GeocodeResult,
  GeocodingService,
} from './geocoding.types.js';

/** The only region DankDash delivers to. */
export const SERVED_REGION = 'MN';
export const SERVED_COUNTRY = 'US';

export type AddressValidationErrorCode =
  | 'ADDRESS_COUNTRY_NOT_SERVED'
  | 'ADDRESS_REGION_NOT_SERVED'
  | 'ADDRESS_NOT_GEOCODABLE'
  | 'ADDRESS_OUT_OF_STATE'
  | 'ADDRESS_IMPRECISE'
  | 'ADDRESS_LOCATION_MISMATCH'
  | 'ADDRESS_NOT_VALIDATED';

/**
 * 422: the address cannot be used for delivery. `code` tells the client which
 * field to fix. Never carries the street address itself in `details`.
 */
export class AddressValidationError extends DomainError {
  public readonly code: AddressValidationErrorCode;
  public readonly statusCode = 422;

  constructor(
    code: AddressValidationErrorCode,
    message: string,
    details: ErrorDetails = {},
    cause?: unknown,
  ) {
    super(message, details, cause);
    this.code = code;
  }
}

export interface DeliveryAddressInput {
  readonly line1: string;
  readonly line2: string | null;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly country: string;
  readonly clientLocation: GeoCoordinate;
}

export interface VerifiedDeliveryAddress {
  /** Normalised region (`MN`). */
  readonly region: string;
  /** Normalised country (`US`). */
  readonly country: string;
  /** Geocoded location. This, not the client's pin, is what gets stored. */
  readonly location: GeoCoordinate;
  readonly driftMeters: number;
}

export interface AddressVerificationOptions {
  readonly maxDriftMeters: number;
}

/** Normalises a free-text region to a USPS code when it names Minnesota. */
export function normalizeRegion(region: string): string {
  const upper = region.trim().toUpperCase();
  return upper === 'MINNESOTA' ? SERVED_REGION : upper;
}

const EARTH_RADIUS_METERS = 6_371_008.8;

export function haversineMeters(a: GeoCoordinate, b: GeoCoordinate): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export async function verifyDeliveryAddress(
  geocoder: GeocodingService,
  input: DeliveryAddressInput,
  options: AddressVerificationOptions,
): Promise<VerifiedDeliveryAddress> {
  const country = input.country.trim().toUpperCase();
  if (country !== SERVED_COUNTRY) {
    throw new AddressValidationError(
      'ADDRESS_COUNTRY_NOT_SERVED',
      'DankDash only delivers to addresses in the United States',
      { country },
    );
  }
  const region = normalizeRegion(input.region);
  if (region !== SERVED_REGION) {
    throw new AddressValidationError(
      'ADDRESS_REGION_NOT_SERVED',
      'DankDash only delivers to addresses in Minnesota',
      { region },
    );
  }

  const query: GeocodeQuery = {
    line1: input.line1,
    line2: input.line2,
    city: input.city,
    region,
    postalCode: input.postalCode,
    country,
    clientLocation: input.clientLocation,
  };
  const result: GeocodeResult | null = await geocoder.geocode(query);
  if (result === null) {
    throw new AddressValidationError(
      'ADDRESS_NOT_GEOCODABLE',
      'We could not find this address. Check the street, city and ZIP code.',
    );
  }
  if (result.countryCode !== SERVED_COUNTRY) {
    throw new AddressValidationError(
      'ADDRESS_COUNTRY_NOT_SERVED',
      'This address is not in the United States',
      { geocodedCountry: result.countryCode },
    );
  }
  if (result.stateCode !== SERVED_REGION) {
    throw new AddressValidationError(
      'ADDRESS_OUT_OF_STATE',
      'This address is outside Minnesota. Cannabis cannot be delivered across state lines.',
      { geocodedState: result.stateCode },
    );
  }
  if (result.precision === 'approximate') {
    throw new AddressValidationError(
      'ADDRESS_IMPRECISE',
      'We could only locate this address approximately. Add the full street address.',
      { precision: result.precision },
    );
  }
  const driftMeters = haversineMeters(input.clientLocation, result.location);
  if (driftMeters > options.maxDriftMeters) {
    throw new AddressValidationError(
      'ADDRESS_LOCATION_MISMATCH',
      'The map pin does not match the street address. Re-select the address and try again.',
      { driftMeters: Math.round(driftMeters), maxDriftMeters: options.maxDriftMeters },
    );
  }
  return { region, country, location: result.location, driftMeters };
}
