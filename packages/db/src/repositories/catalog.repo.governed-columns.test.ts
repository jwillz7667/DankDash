/**
 * `omitGovernedColumns` must drop exactly the columns listed in
 * GOVERNED_PRODUCT_COLUMNS (audit L-11). The destructuring in the helper is a
 * hand-written list, so this pins it to the constant: adding a governed column
 * without extending the helper fails here.
 */
import { describe, expect, it } from 'vitest';
import { GOVERNED_PRODUCT_COLUMNS, omitGovernedColumns } from './catalog.repo.js';

describe('omitGovernedColumns', () => {
  it('drops every governed column and keeps the rest', () => {
    const patch = {
      productType: 'edible',
      thcMgPerUnit: '1.000',
      cbdMgPerUnit: '2.000',
      weightGramsPerUnit: '3.000',
      servingCount: 2,
      thcMgPerServing: '5.000',
      name: 'Kept',
      isActive: true,
    } as const;
    const governed = Object.keys(patch).filter((k) =>
      (GOVERNED_PRODUCT_COLUMNS as readonly string[]).includes(k),
    );
    expect(governed.sort()).toEqual([...GOVERNED_PRODUCT_COLUMNS].sort());

    expect(omitGovernedColumns(patch)).toEqual({ name: 'Kept', isActive: true });
  });

  it('returns an equal copy of a patch without governed columns', () => {
    const patch = { name: 'Only' };
    const out = omitGovernedColumns(patch);
    expect(out).toEqual(patch);
    expect(out).not.toBe(patch);
  });
});
