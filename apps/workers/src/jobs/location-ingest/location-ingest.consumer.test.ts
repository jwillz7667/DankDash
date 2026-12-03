/**
 * Error classification used by the location ingest dead-letter policy
 * (audit H-20). The stream behaviour itself is covered against a real
 * Redis in test/integration/location-ingest.consumer.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { isDataError, sqlStateOf } from './location-ingest.consumer.js';

describe('sqlStateOf', () => {
  it('reads the SQLSTATE from the error or its cause chain', () => {
    expect(sqlStateOf(Object.assign(new Error('x'), { code: '23505' }))).toBe('23505');
    const wrapped = new Error('Failed query', {
      cause: new Error('inner', { cause: Object.assign(new Error('pg'), { code: '22003' }) }),
    });
    expect(sqlStateOf(wrapped)).toBe('22003');
  });

  it('ignores non-SQLSTATE codes and non-errors', () => {
    expect(sqlStateOf(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBeUndefined();
    expect(sqlStateOf('boom')).toBeUndefined();
    expect(sqlStateOf(null)).toBeUndefined();
  });
});

describe('isDataError', () => {
  it('is true only for data exceptions and integrity violations', () => {
    expect(isDataError(Object.assign(new Error('x'), { code: '22003' }))).toBe(true);
    expect(isDataError(Object.assign(new Error('x'), { code: '23502' }))).toBe(true);
    expect(isDataError(Object.assign(new Error('x'), { code: '08006' }))).toBe(false);
    expect(isDataError(Object.assign(new Error('x'), { code: '53300' }))).toBe(false);
    expect(isDataError(new Error('Connection terminated unexpectedly'))).toBe(false);
  });
});
