import { describe, expect, it } from 'vitest';
import { DANKDASH_ATTRS } from '../src/otel/attributes.js';

describe('DANKDASH_ATTRS', () => {
  it('namespaces every attribute as dankdash.<resource>.<field> with no duplicates', () => {
    const names = Object.values(DANKDASH_ATTRS);
    for (const name of names) expect(name).toMatch(/^dankdash\.[a-z]+\.[a-z_]+$/u);
    expect(new Set(names).size).toBe(names.length);
  });
});
