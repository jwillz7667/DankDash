import { describe, expect, it } from 'vitest';
import {
  SMS_NAME_MAX,
  formatMilesShort,
  formatMinutes,
  formatOrderShort,
  formatUsdCents,
  sanitizeSmsField,
} from './format.js';

describe('formatUsdCents', () => {
  it('formats whole-dollar cents with $ prefix and two decimals', () => {
    expect(formatUsdCents(0)).toBe('$0.00');
    expect(formatUsdCents(100)).toBe('$1.00');
    expect(formatUsdCents(2_499)).toBe('$24.99');
    expect(formatUsdCents(123_456)).toBe('$1,234.56');
  });
});

describe('formatMilesShort', () => {
  it('renders one decimal with " mi" suffix', () => {
    expect(formatMilesShort(0)).toBe('0.0 mi');
    expect(formatMilesShort(1.234)).toBe('1.2 mi');
    // Use 12.96 not 12.95 — IEEE-754 stores 12.95 as 12.94999... so
    // toFixed(1) produces '12.9' which is technically correct but
    // confusing in a "rounds up" assertion. 12.96 round-trips cleanly.
    expect(formatMilesShort(12.96)).toBe('13.0 mi');
  });
});

describe('formatMinutes', () => {
  it('returns "less than a minute" for 0 and negative inputs', () => {
    expect(formatMinutes(0)).toBe('less than a minute');
    expect(formatMinutes(-3)).toBe('less than a minute');
  });

  it('singularizes "1 minute"', () => {
    expect(formatMinutes(1)).toBe('1 minute');
  });

  it('pluralizes anything > 1', () => {
    expect(formatMinutes(2)).toBe('2 minutes');
    expect(formatMinutes(90)).toBe('90 minutes');
  });
});

describe('formatOrderShort', () => {
  it('prefixes the order short code with # (audit L-18)', () => {
    expect(formatOrderShort('DD7K2Q')).toBe('#DD7K2Q');
  });

  it('gives two orders placed in the same minute different references', () => {
    // UUIDv7 ids minted ms apart share their first 8 hex chars; short codes do not.
    expect(formatOrderShort('AB12CD')).not.toBe(formatOrderShort('XY98ZW'));
  });
});

describe('sanitizeSmsField', () => {
  it('removes URLs, schemes and bare domains', () => {
    expect(sanitizeSmsField('Ann https://evil.test/x', SMS_NAME_MAX)).toBe('Ann');
    expect(sanitizeSmsField('Ann www.evil.test', SMS_NAME_MAX)).toBe('Ann');
    expect(sanitizeSmsField('Ann evil.co/claim', SMS_NAME_MAX)).toBe('Ann');
  });

  it('keeps accented letters, apostrophes and hyphens; drops the rest', () => {
    expect(sanitizeSmsField("José O'Neil-Ruiz!! 💸", SMS_NAME_MAX)).toBe("José O'Neil-Ruiz");
  });

  it('truncates and falls back when nothing is left', () => {
    expect(sanitizeSmsField('A'.repeat(50), 10)).toBe('A'.repeat(10));
    expect(sanitizeSmsField('http://only.link', 10)).toBe('Your driver');
  });
});
