/**
 * Checkout hand-off DTOs: the optional driver tip pinned in the remediation
 * contracts ("Checkout handoff tip").
 */
import { describe, expect, it } from 'vitest';
import {
  CheckoutHandoffExchangeResponseSchema,
  CheckoutHandoffRequestSchema,
} from './checkout-handoff.dto.js';

const CART_ID = '01935f3d-0000-7000-8000-000000000020';
const ADDRESS_ID = '01935f3d-0000-7000-8000-000000000060';
const USER_ID = '01935f3d-0000-7000-8000-000000000001';

describe('CheckoutHandoffRequestSchema', () => {
  it('accepts a request without a tip and with an in-range tip', () => {
    expect(
      CheckoutHandoffRequestSchema.safeParse({ cartId: CART_ID, deliveryAddressId: ADDRESS_ID })
        .success,
    ).toBe(true);
    const parsed = CheckoutHandoffRequestSchema.parse({
      cartId: CART_ID,
      deliveryAddressId: ADDRESS_ID,
      driverTipCents: 500,
    });
    expect(parsed.driverTipCents).toBe(500);
  });

  it.each([199, 50_001, 2.5, '500'])('rejects tip %j (same bounds as checkout)', (tip) => {
    expect(
      CheckoutHandoffRequestSchema.safeParse({
        cartId: CART_ID,
        deliveryAddressId: ADDRESS_ID,
        driverTipCents: tip,
      }).success,
    ).toBe(false);
  });
});

describe('CheckoutHandoffExchangeResponseSchema', () => {
  const base = {
    accessToken: 'a.b.c',
    tokenType: 'Bearer',
    expiresInSeconds: 900,
    cartId: CART_ID,
    deliveryAddressId: ADDRESS_ID,
    userId: USER_ID,
  } as const;

  it('requires driverTipCents as an integer or null', () => {
    expect(
      CheckoutHandoffExchangeResponseSchema.safeParse({ ...base, driverTipCents: 300 }).success,
    ).toBe(true);
    expect(
      CheckoutHandoffExchangeResponseSchema.safeParse({ ...base, driverTipCents: null }).success,
    ).toBe(true);
    expect(CheckoutHandoffExchangeResponseSchema.safeParse(base).success).toBe(false);
  });

  it('requires the exchanged user id (L-9: checkout-web confirms an account switch)', () => {
    const { userId: _omitted, ...withoutUser } = { ...base, driverTipCents: null };
    expect(CheckoutHandoffExchangeResponseSchema.safeParse(withoutUser).success).toBe(false);
    expect(
      CheckoutHandoffExchangeResponseSchema.safeParse({
        ...base,
        driverTipCents: null,
        userId: 'not-a-uuid',
      }).success,
    ).toBe(false);
  });
});
