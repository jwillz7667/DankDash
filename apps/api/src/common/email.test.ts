import { describe, expect, it } from 'vitest';
import { NormalizedEmailSchema, normalizeEmail } from './email.js';

describe('normalizeEmail', () => {
  it('trims, NFKC-folds and lower-cases', () => {
    expect(normalizeEmail('  Jane@Example.COM \t')).toBe('jane@example.com');
    // Full-width letters fold to ASCII under NFKC.
    expect(normalizeEmail('ｊａｎｅ@example.com')).toBe('jane@example.com');
  });

  it('the schema validates after normalizing', () => {
    expect(NormalizedEmailSchema.parse(' Jane@Example.com ')).toBe('jane@example.com');
    expect(NormalizedEmailSchema.safeParse('not-an-email').success).toBe(false);
    expect(NormalizedEmailSchema.safeParse(`${'a'.repeat(250)}@x.co`).success).toBe(false);
  });
});
