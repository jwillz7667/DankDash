import { describe, expect, it, vi } from 'vitest';
import {
  confirmationMaxAgeSeconds,
  decideHandoff,
  decideSessionReplacement,
  digestHandoff,
  parseConfirmation,
  parseSession,
  serializeSession,
  type CheckoutSession,
} from './session.js';

const SESSION: CheckoutSession = {
  accessToken: 'header.payload.sig',
  cartId: '00000000-0000-0000-0000-0000000000c1',
  deliveryAddressId: '00000000-0000-0000-0000-0000000000a1',
  handoffDigest: 'a'.repeat(64),
  driverTipCents: 700,
  expiresAt: 1_900_000_000_000,
  userId: '00000000-0000-4000-8000-0000000000e1',
};

describe('session (de)serialization', () => {
  it('round-trips a valid session', () => {
    expect(parseSession(serializeSession(SESSION))).toEqual(SESSION);
  });

  it('returns null for an undefined or empty cookie', () => {
    expect(parseSession(undefined)).toBeNull();
    expect(parseSession('')).toBeNull();
  });

  it('returns null for malformed JSON and logs the cookie name, never its value', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(parseSession('{not json secret-access-token')).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const line = String(warnSpy.mock.calls[0]?.[0]);
    expect(line).toContain('dd_checkout');
    expect(line).toContain('SyntaxError');
    expect(line).not.toContain('secret-access-token');
    warnSpy.mockRestore();
  });

  it('returns null when the payload fails the schema', () => {
    expect(parseSession(JSON.stringify({ accessToken: 'x' }))).toBeNull();
    expect(parseSession(JSON.stringify({ ...SESSION, cartId: 'not-a-uuid' }))).toBeNull();
  });

  it('treats a pre-L-9 cookie (no hand-off digest) as no session', () => {
    const legacy = {
      accessToken: SESSION.accessToken,
      cartId: SESSION.cartId,
      deliveryAddressId: SESSION.deliveryAddressId,
    };
    expect(parseSession(JSON.stringify(legacy))).toBeNull();
  });

  it('parses the read-only confirmation session', () => {
    const raw = JSON.stringify({
      accessToken: 't',
      orderId: '00000000-0000-0000-0000-0000000000f1',
    });
    expect(parseConfirmation(raw)).toEqual({
      accessToken: 't',
      orderId: '00000000-0000-0000-0000-0000000000f1',
    });
    expect(parseConfirmation(JSON.stringify({ accessToken: 't', orderId: '1 OR 1' }))).toBeNull();
  });
});

describe('session userId', () => {
  it('treats a cookie without a user id as no session', () => {
    const { userId: _dropped, ...legacy } = SESSION;
    expect(parseSession(JSON.stringify(legacy))).toBeNull();
  });
});

describe('decideSessionReplacement (L-9 login CSRF)', () => {
  it('replaces directly when there is no session', () => {
    expect(decideSessionReplacement(null, SESSION.userId)).toBe('replace');
  });

  it('replaces directly for the same user', () => {
    expect(decideSessionReplacement(SESSION, SESSION.userId)).toBe('replace');
  });

  it('asks for confirmation when the hand-off is for a different user', () => {
    expect(decideSessionReplacement(SESSION, '00000000-0000-4000-8000-0000000000e2')).toBe(
      'confirm',
    );
  });
});

describe('decideHandoff (L-9)', () => {
  it('goes to the account-switch step for the hand-off already pending confirmation', () => {
    const pending = { ...SESSION, handoffDigest: 'c'.repeat(64) };
    expect(decideHandoff(SESSION, 'c'.repeat(64), pending)).toBe('confirm');
    expect(decideHandoff(SESSION, 'd'.repeat(64), pending)).toBe('exchange');
  });

  it('exchanges a new hand-off even when a session cookie exists', () => {
    expect(decideHandoff(SESSION, 'b'.repeat(64))).toBe('exchange');
  });

  it('goes to review for the same hand-off (reload / double submit)', () => {
    expect(decideHandoff(SESSION, SESSION.handoffDigest)).toBe('review');
  });

  it('exchanges when there is no session', () => {
    expect(decideHandoff(null, 'b'.repeat(64))).toBe('exchange');
  });

  it('without a hand-off: review with a session, expired without', () => {
    expect(decideHandoff(SESSION, null)).toBe('review');
    expect(decideHandoff(null, null)).toBe('expired');
  });
});

describe('digestHandoff', () => {
  it('is a stable hex SHA-256 and differs per token', async () => {
    const a = await digestHandoff('token-a');
    expect(a).toMatch(/^[0-9a-f]{64}$/u);
    expect(await digestHandoff('token-a')).toBe(a);
    expect(await digestHandoff('token-b')).not.toBe(a);
  });
});

describe('confirmationMaxAgeSeconds', () => {
  it('caps at 10 minutes and never outlives the token', () => {
    const now = 1_000_000;
    expect(confirmationMaxAgeSeconds(now + 3_600_000, now)).toBe(600);
    expect(confirmationMaxAgeSeconds(now + 120_000, now)).toBe(120);
    expect(confirmationMaxAgeSeconds(now - 1, now)).toBe(0);
  });
});
