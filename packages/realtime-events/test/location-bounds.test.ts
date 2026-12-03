import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  LOCATION_BOUNDS,
  boundLocationField,
  lenientLocationField,
  strictLocationField,
} from '../src/location-bounds.js';
import { driverLocationPayloadSchema } from '../src/schemas.js';

const BASE = {
  driverId: '01935f3d-0000-7000-8000-000000000001',
  orderId: null,
  customerId: null,
  dispensaryId: null,
  lat: 44.97,
  lng: -93.26,
  accuracyMeters: 5,
  speedMps: 12.345,
  headingDeg: 90,
  recordedAt: '2026-05-19T12:00:00.000Z',
};

describe('location bounds (audit H-20)', () => {
  it('fit inside the driver_location_history column precision', () => {
    expect(LOCATION_BOUNDS.accuracyMeters.max).toBeLessThan(999_999.99);
    expect(LOCATION_BOUNDS.speedMps.max).toBeLessThan(9_999.99);
    expect(LOCATION_BOUNDS.headingDeg.max).toBeLessThan(999.99);
  });

  it('boundLocationField keeps sane values (2 dp) and nulls the rest', () => {
    expect(boundLocationField('speedMps', 12.345)).toBe(12.35);
    expect(boundLocationField('speedMps', -1)).toBeNull();
    expect(boundLocationField('speedMps', 10_000)).toBeNull();
    expect(boundLocationField('speedMps', Number.NaN)).toBeNull();
    expect(boundLocationField('speedMps', '3')).toBeNull();
    expect(boundLocationField('accuracyMeters', 0)).toBeNull();
    expect(boundLocationField('accuracyMeters', 1e9)).toBeNull();
    expect(boundLocationField('headingDeg', 360)).toBe(360);
  });

  it('lenient edge fields drop bad values instead of failing the ping', () => {
    const schema = z.object({ speedMps: lenientLocationField('speedMps') });
    expect(schema.parse({ speedMps: 1e12 })).toEqual({ speedMps: undefined });
    expect(schema.parse({})).toEqual({ speedMps: undefined });
    expect(schema.parse({ speedMps: 3.14159 })).toEqual({ speedMps: 3.14 });
  });

  it('strict stream fields reject out-of-range values', () => {
    expect(strictLocationField('speedMps').safeParse(101).success).toBe(false);
    expect(strictLocationField('speedMps').safeParse(null).success).toBe(true);
    expect(strictLocationField('accuracyMeters').safeParse(0).success).toBe(false);
    expect(driverLocationPayloadSchema.safeParse(BASE).success).toBe(true);
    expect(driverLocationPayloadSchema.safeParse({ ...BASE, speedMps: 99_999 }).success).toBe(
      false,
    );
    expect(
      driverLocationPayloadSchema.safeParse({ ...BASE, accuracyMeters: 1_000_000 }).success,
    ).toBe(false);
  });
});
