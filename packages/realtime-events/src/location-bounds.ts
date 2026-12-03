/**
 * Bounds for driver location telemetry (audit H-20).
 *
 * `driver_location_history` stores accuracy as numeric(8,2) (max
 * 999 999.99), speed as numeric(6,2) (max 9 999.99) and heading as
 * numeric(5,2). A value outside those columns makes the whole batched
 * INSERT fail, which used to wedge location ingest for every driver. The
 * realtime edge drops out-of-range optional fields, the stream schema
 * rejects them, and the workers' writer re-checks before writing.
 *
 * The limits are physical, well inside the column precision:
 *   - accuracy: a fix worse than 10 km is useless for delivery tracking.
 *   - speed: 100 m/s (360 km/h) is far above any road vehicle. iOS reports
 *     -1 for "speed unknown"; negatives become "no value", not an error.
 *   - heading: degrees in [0, 360].
 */
import { z } from 'zod';

export const LOCATION_BOUNDS = Object.freeze({
  accuracyMeters: { min: 0, max: 10_000 },
  speedMps: { min: 0, max: 100 },
  headingDeg: { min: 0, max: 360 },
});

export type LocationBoundedField = keyof typeof LOCATION_BOUNDS;

/**
 * Returns the value rounded to the column's 2 decimals when it is a finite
 * number within the field's bounds, otherwise null. Accuracy must be
 * strictly positive (a zero radius is not a real fix).
 */
export function boundLocationField(field: LocationBoundedField, value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const { min, max } = LOCATION_BOUNDS[field];
  if (value < min || value > max) return null;
  if (field === 'accuracyMeters' && value <= 0) return null;
  return Math.round(value * 100) / 100;
}

/**
 * Lenient edge parser for an optional telemetry field: anything unusable
 * (wrong type, NaN, out of range, iOS's -1 sentinel) becomes `undefined`
 * instead of failing the whole ping, so the position still lands.
 */
export function lenientLocationField(
  field: LocationBoundedField,
): z.ZodEffects<z.ZodOptional<z.ZodUnknown>, number | undefined, unknown> {
  return z
    .unknown()
    .optional()
    .transform((value) => boundLocationField(field, value) ?? undefined);
}

/** Strict stream-side schema for a bounded, nullable telemetry field. */
export function strictLocationField(field: LocationBoundedField): z.ZodNullable<z.ZodNumber> {
  const { min, max } = LOCATION_BOUNDS[field];
  const base = z.number().finite().min(min).max(max);
  return (field === 'accuracyMeters' ? base.positive() : base).nullable();
}
