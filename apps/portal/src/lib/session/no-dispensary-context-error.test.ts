import { DomainError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { isNoDispensaryContextError as fromOrders } from '../orders/actions-errors.js';
import { NoDispensaryContextError as FromStaff } from '../staff/actions-errors.js';
import {
  isNoDispensaryContextError,
  NoDispensaryContextError,
} from './no-dispensary-context-error.js';

describe('NoDispensaryContextError', () => {
  it('is a DomainError with a stable code, status and name', () => {
    const err = new NoDispensaryContextError();
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe('NO_DISPENSARY_CONTEXT');
    expect(err.statusCode).toBe(403);
    expect(err.name).toBe('NoDispensaryContextError');
  });

  it('is one class across every actions-errors module', () => {
    expect(FromStaff).toBe(NoDispensaryContextError);
    expect(fromOrders(new FromStaff())).toBe(true);
    expect(isNoDispensaryContextError(new Error('other'))).toBe(false);
  });
});
