import { describe, expect, it } from 'vitest';
import { isPgUniqueViolation } from './pg-errors.js';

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
