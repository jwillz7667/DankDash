/**
 * Server-side geocoding contract (audit H-2).
 *
 * Delivery addresses used to be stored with whatever latitude/longitude the
 * client sent, so a Hudson, WI street address carrying Twin Cities
 * coordinates passed the delivery geofence. The API now geocodes every
 * address itself and derives the stored location from the geocoder; the
 * client's coordinates only feed a drift check.
 *
 * Implementations:
 *   - `GoogleGeocodingService` — production (Google Geocoding API).
 *   - `FakeGeocodingService`   — deterministic stand-in for local dev and
 *                                tests. Refused at boot in production.
 */

export const GEOCODING_SERVICE = Symbol.for('GEOCODING_SERVICE');

export interface GeoCoordinate {
  readonly latitude: number;
  readonly longitude: number;
}

export interface GeocodeQuery {
  readonly line1: string;
  readonly line2: string | null;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly country: string;
  /**
   * The coordinates the client submitted. Real providers ignore this; the
   * caller compares it against the result. Only the fake provider reads it,
   * to stand in for a real geocode in local development.
   */
  readonly clientLocation: GeoCoordinate;
}

/**
 * How precisely the geocoder pinned the address. `approximate` means a
 * ZIP/city-level centroid, which is not precise enough to deliver to or to
 * test against a delivery polygon.
 */
export type GeocodePrecision =
  | 'rooftop'
  | 'range_interpolated'
  | 'geometric_center'
  | 'approximate';

export interface GeocodeResult {
  readonly location: GeoCoordinate;
  /** ISO 3166-1 alpha-2, upper case (e.g. `US`). `null` if not returned. */
  readonly countryCode: string | null;
  /** USPS state code, upper case (e.g. `MN`). `null` if not returned. */
  readonly stateCode: string | null;
  readonly precision: GeocodePrecision;
}

export interface GeocodingService {
  /** `null` when the provider found no match for the address. */
  geocode(query: GeocodeQuery): Promise<GeocodeResult | null>;
}
