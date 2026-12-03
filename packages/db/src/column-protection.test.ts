import { EncryptionError, ValidationError } from '@dankdash/types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertIsoDateForSealing,
  blindIndex,
  columnProtection,
  isColumnProtectionInstalled,
  openColumn,
  sealColumn,
  uninstallColumnProtection,
} from './column-protection.js';
import { ENCRYPTION_CONTEXT } from './encryption.js';
import { installTestColumnProtection } from './testing/column-protection.js';

const CTX = ENCRYPTION_CONTEXT.USER_DATE_OF_BIRTH;

afterEach(() => {
  uninstallColumnProtection();
});

describe('column protection', () => {
  it('fails closed when nothing is installed', () => {
    expect(isColumnProtectionInstalled()).toBe(false);
    expect(() => columnProtection()).toThrow(EncryptionError);
    expect(() => sealColumn('1990-01-15', CTX)).toThrow(/not installed/);
    expect(() => blindIndex('ref', 'payment_methods.aeropay_payment_method_ref')).toThrow(
      EncryptionError,
    );
  });

  it('passes undefined / null through sealColumn without needing a cipher', () => {
    expect(sealColumn(undefined, CTX)).toBeUndefined();
    expect(sealColumn(null, CTX)).toBeNull();
  });

  it('reads legacy plaintext without a cipher when nothing is sealed', () => {
    expect(openColumn(null, '1990-01-15', CTX)).toBe('1990-01-15');
    expect(openColumn(null, null, CTX)).toBeNull();
  });

  it('round-trips a sealed value', () => {
    installTestColumnProtection();
    const sealed = sealColumn('1990-01-15', CTX);
    expect(sealed).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(sealed!).toString('utf8')).not.toContain('1990-01-15');
    expect(openColumn(sealed!, null, CTX)).toBe('1990-01-15');
  });

  it('prefers non-null legacy plaintext over a sealed value (old-instance write wins)', () => {
    installTestColumnProtection();
    const sealed = sealColumn('1990-01-15', CTX)!;
    expect(openColumn(sealed, '1971-02-02', CTX)).toBe('1971-02-02');
    // Plaintext wins without touching the cipher at all.
    uninstallColumnProtection();
    expect(openColumn(sealed, '1971-02-02', CTX)).toBe('1971-02-02');
  });

  it('refuses to open a value under another column context', () => {
    installTestColumnProtection();
    const sealed = sealColumn('acct-1', ENCRYPTION_CONTEXT.DRIVER_AEROPAY_ACCOUNT_REF)!;
    expect(() =>
      openColumn(sealed, null, ENCRYPTION_CONTEXT.DISPENSARY_AEROPAY_ACCOUNT_REF),
    ).toThrow(EncryptionError);
  });

  it('produces a deterministic blind index per context', () => {
    installTestColumnProtection();
    const a = blindIndex('ba_123', 'payment_methods.aeropay_payment_method_ref');
    expect(blindIndex('ba_123', 'payment_methods.aeropay_payment_method_ref')).toEqual(a);
    expect(blindIndex('ba_124', 'payment_methods.aeropay_payment_method_ref')).not.toEqual(a);
  });
});

describe('assertIsoDateForSealing', () => {
  it('accepts calendar dates after 1900-01-01 and nullish values', () => {
    expect(() => assertIsoDateForSealing('1990-01-15', 'dob')).not.toThrow();
    expect(() => assertIsoDateForSealing('2000-02-29', 'dob')).not.toThrow();
    expect(() => assertIsoDateForSealing(null, 'dob')).not.toThrow();
    expect(() => assertIsoDateForSealing(undefined, 'dob')).not.toThrow();
  });

  it.each(['1900-01-01', '1899-12-31', '1990-02-30', '2001-02-29', '1990-1-5', 'not-a-date', ''])(
    'rejects %s',
    (value) => {
      expect(() => assertIsoDateForSealing(value, 'dob')).toThrow(ValidationError);
    },
  );
});
