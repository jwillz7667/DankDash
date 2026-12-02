/**
 * Strict allowlist for vendor image keys (audit L-10). The old checks were a
 * prefix test plus a `..` segment test, which percent-encoded dot segments and
 * backslashes walked straight past. Every bypass shape from the audit is
 * pinned here as a rejection.
 */
import { describe, expect, it } from 'vitest';
import {
  dispensaryImagePrefix,
  isDispensaryImageKeyOwnedBy,
  mintDispensaryImageKey,
  parseDispensaryImageKey,
} from './dispensary-image-keys.js';

const SELF = '01935f3d-0000-7000-8000-00000000000a';
const OTHER = '01935f3d-0000-7000-8000-00000000000b';
const OBJ = '019a1b2c-3d4e-7f00-8abc-0123456789ab';
const ALL = ['brand', 'listings', 'products'] as const;

describe('parseDispensaryImageKey', () => {
  it('parses a minted key into its parts', () => {
    expect(parseDispensaryImageKey(`dispensaries/${SELF}/listings/${OBJ}.webp`)).toEqual({
      dispensaryId: SELF,
      family: 'listings',
      objectId: OBJ,
      extension: 'webp',
    });
  });

  it('round-trips every key the minter produces', () => {
    for (const family of ALL) {
      for (const ext of ['jpg', 'png', 'webp'] as const) {
        const key = mintDispensaryImageKey(SELF, family, ext);
        expect(key.startsWith(dispensaryImagePrefix(SELF, family))).toBe(true);
        expect(parseDispensaryImageKey(key)?.family).toBe(family);
      }
    }
  });

  it.each([
    ['percent-encoded dot segments', `dispensaries/${SELF}/listings/%2e%2e/%2e%2e/${OTHER}/x.jpg`],
    ['percent-encoded slash', `dispensaries/${SELF}/listings/${OBJ}%2Fx.jpg`],
    ['backslash traversal', `dispensaries/${SELF}/listings/..\\..\\${OTHER}\\${OBJ}.jpg`],
    ['plain dot segments', `dispensaries/${SELF}/listings/../../${OTHER}/listings/${OBJ}.jpg`],
    ['double slash', `dispensaries/${SELF}//listings/${OBJ}.jpg`],
    ['leading slash', `/dispensaries/${SELF}/listings/${OBJ}.jpg`],
    ['query string', `dispensaries/${SELF}/listings/${OBJ}.jpg?x=1`],
    ['fragment', `dispensaries/${SELF}/listings/${OBJ}.jpg#x`],
    ['trailing newline', `dispensaries/${SELF}/listings/${OBJ}.jpg\n`],
    ['uppercase hex', `dispensaries/${SELF}/listings/${OBJ.toUpperCase()}.jpg`],
    ['non-v7 object id', `dispensaries/${SELF}/listings/01935f3d-0000-4000-8000-00000000000a.jpg`],
    ['unknown family', `dispensaries/${SELF}/coa/${OBJ}.jpg`],
    ['svg extension', `dispensaries/${SELF}/listings/${OBJ}.svg`],
    ['double extension', `dispensaries/${SELF}/listings/${OBJ}.jpg.html`],
    ['legacy free-form name', `dispensaries/${SELF}/hero.jpg`],
    ['nested path', `dispensaries/${SELF}/listings/a/${OBJ}.jpg`],
    ['tenant id lookalike', `dispensaries/${SELF}-evil/listings/${OBJ}.jpg`],
    ['empty', ''],
  ])('rejects %s', (_label, key) => {
    expect(parseDispensaryImageKey(key)).toBeNull();
  });
});

describe('isDispensaryImageKeyOwnedBy', () => {
  const key = `dispensaries/${SELF}/products/${OBJ}.png`;

  it('accepts the caller tenant in an allowed family', () => {
    expect(isDispensaryImageKeyOwnedBy(SELF, key, ALL)).toBe(true);
  });

  it('compares the dispensary id case-insensitively', () => {
    expect(isDispensaryImageKeyOwnedBy(SELF.toUpperCase(), key, ALL)).toBe(true);
  });

  it('rejects another tenant', () => {
    expect(isDispensaryImageKeyOwnedBy(OTHER, key, ALL)).toBe(false);
  });

  it('rejects a family outside the allowed set', () => {
    expect(isDispensaryImageKeyOwnedBy(SELF, key, ['listings'])).toBe(false);
  });
});
