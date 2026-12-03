import { describe, expect, it } from 'vitest';
import { VENDOR_CANCEL_REASON_MAX } from '../api/vendor-orders.js';
import { CancelReasonSchema } from './schemas.js';

describe('CancelReasonSchema (vendor STORE_CANCEL)', () => {
  it('trims and accepts 1 to 280 characters', () => {
    expect(CancelReasonSchema.parse('  Out of stock  ')).toBe('Out of stock');
    expect(CancelReasonSchema.safeParse('x'.repeat(VENDOR_CANCEL_REASON_MAX)).success).toBe(true);
  });

  it('rejects a blank or over-long reason', () => {
    expect(CancelReasonSchema.safeParse('   ').success).toBe(false);
    expect(CancelReasonSchema.safeParse('x'.repeat(VENDOR_CANCEL_REASON_MAX + 1)).success).toBe(
      false,
    );
  });
});
