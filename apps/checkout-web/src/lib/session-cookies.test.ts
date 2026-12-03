import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface CookieWrite {
  readonly name: string;
  readonly value: string;
  readonly options: Record<string, unknown>;
}

const jar = new Map<string, string>();
const writes: CookieWrite[] = [];

vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => {
        const value = jar.get(name);
        return value === undefined ? undefined : { name, value };
      },
      set: (name: string, value: string, options: Record<string, unknown>) => {
        writes.push({ name, value, options });
        jar.set(name, value);
      },
    }),
}));

const {
  CONFIRMATION_COOKIE,
  CONFIRMATION_PATH,
  SESSION_COOKIE,
  clearCheckoutSession,
  getCheckoutSession,
  getConfirmationSession,
  setCheckoutSession,
  setConfirmationSession,
} = await import('./session.js');

const SESSION = {
  accessToken: 'header.payload.sig',
  cartId: '00000000-0000-0000-0000-0000000000c1',
  deliveryAddressId: '00000000-0000-0000-0000-0000000000a1',
  handoffDigest: 'a'.repeat(64),
  driverTipCents: 700,
  expiresAt: 1_900_000_000_000,
};

beforeEach(() => {
  jar.clear();
  writes.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('checkout session cookie', () => {
  it('writes an httpOnly, lax, site-wide cookie and reads it back', async () => {
    await setCheckoutSession(SESSION, 900);
    expect(writes[0]).toMatchObject({
      name: SESSION_COOKIE,
      options: { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 900, secure: false },
    });
    await expect(getCheckoutSession()).resolves.toEqual(SESSION);
  });

  it('marks the cookie Secure in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await setCheckoutSession(SESSION, 900);
    expect(writes[0]?.options['secure']).toBe(true);
  });

  it('clears the session with an immediately expiring empty cookie', async () => {
    await setCheckoutSession(SESSION, 900);
    await clearCheckoutSession();
    expect(writes[1]).toMatchObject({ name: SESSION_COOKIE, value: '', options: { maxAge: 0 } });
    await expect(getCheckoutSession()).resolves.toBeNull();
  });
});

describe('confirmation cookie', () => {
  const CONFIRMATION = {
    accessToken: 'header.payload.sig',
    orderId: '00000000-0000-4000-8000-0000000000d1',
  };

  it('scopes the cookie to the confirmation path', async () => {
    await setConfirmationSession(CONFIRMATION, 120);
    await expect(getConfirmationSession()).resolves.toEqual(CONFIRMATION);
    expect(writes[0]).toMatchObject({
      name: CONFIRMATION_COOKIE,
      options: { path: CONFIRMATION_PATH, maxAge: 120, httpOnly: true },
    });
  });

  it('writes nothing when the handoff token has already expired', async () => {
    await setConfirmationSession(CONFIRMATION, 0);
    expect(writes).toHaveLength(0);
    await expect(getConfirmationSession()).resolves.toBeNull();
  });
});
