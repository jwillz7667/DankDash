import { describe, expect, it } from 'vitest';
import { isPgUniqueViolation, isUniqueViolationOn } from './pg-errors.js';

describe('isPgUniqueViolation', () => {
  it('matches a bare postgres-js error', () => {
    expect(isPgUniqueViolation({ code: '23505', constraint_name: 'x_uq' })).toBe(true);
    expect(isPgUniqueViolation({ code: '23505', constraint_name: 'x_uq' }, 'x_uq')).toBe(true);
    expect(isPgUniqueViolation({ code: '23505', constraint_name: 'x_uq' }, 'y_uq')).toBe(false);
  });

  it('walks the cause chain Drizzle wraps errors in', () => {
    const wrapped = { message: 'Failed query', cause: { code: '23505', constraint: 'x_uq' } };
    expect(isPgUniqueViolation(wrapped, 'x_uq')).toBe(true);
  });

  it('rejects other SQLSTATEs and non-objects', () => {
    expect(isPgUniqueViolation({ code: '23503' })).toBe(false);
    expect(isPgUniqueViolation(null)).toBe(false);
    expect(isPgUniqueViolation('23505')).toBe(false);
  });

  it('stops after a bounded cause depth', () => {
    let err: { cause?: unknown; code?: string } = { code: '23505' };
    for (let i = 0; i < 10; i += 1) err = { cause: err };
    expect(isPgUniqueViolation(err)).toBe(false);
  });
});

const INDEX = 'dispensary_listings_disp_sku_active_uq';

describe('isUniqueViolationOn', () => {
  it('matches a bare postgres-js error by SQLSTATE and constraint_name', () => {
    expect(isUniqueViolationOn({ code: '23505', constraint_name: INDEX }, INDEX)).toBe(true);
  });

  it('matches through a Drizzle-style cause chain', () => {
    const wrapped = { message: 'Failed query', cause: { code: '23505', constraint_name: INDEX } };
    expect(isUniqueViolationOn(wrapped, INDEX)).toBe(true);
  });

  it('accepts the `constraint` spelling used by other drivers', () => {
    expect(isUniqueViolationOn({ code: '23505', constraint: INDEX }, INDEX)).toBe(true);
  });

  it('rejects other constraints, other SQLSTATEs and non-objects', () => {
    expect(isUniqueViolationOn({ code: '23505', constraint_name: 'other_uq' }, INDEX)).toBe(false);
    expect(isUniqueViolationOn({ code: '23505' }, INDEX)).toBe(false);
    expect(isUniqueViolationOn({ code: '23503', constraint_name: INDEX }, INDEX)).toBe(false);
    expect(isUniqueViolationOn(null, INDEX)).toBe(false);
    expect(isUniqueViolationOn('23505', INDEX)).toBe(false);
  });

  it('ignores non-SQLSTATE codes and stops at a bounded depth', () => {
    expect(isUniqueViolationOn({ code: 'ECONNRESET', cause: null }, INDEX)).toBe(false);
    let deep: unknown = { code: '23505', constraint_name: INDEX };
    for (let i = 0; i < 10; i += 1) deep = { cause: deep };
    expect(isUniqueViolationOn(deep, INDEX)).toBe(false);
  });
});
