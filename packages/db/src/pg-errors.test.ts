import { describe, expect, it } from 'vitest';
import { isUniqueViolationOn } from './pg-errors.js';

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
