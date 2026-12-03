import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckoutError } from '@/lib/errors';
import { digestHandoff, type CheckoutSession } from '@/lib/session';

class RedirectSignal extends Error {
  constructor(public readonly to: string) {
    super(`redirect:${to}`);
  }
}

const cookieState: { session: CheckoutSession | null; pending: CheckoutSession | null } = {
  session: null,
  pending: null,
};
const setCheckoutSession = vi.fn(async (s: CheckoutSession) => {
  cookieState.session = s;
});
const clearCheckoutSession = vi.fn(async () => {
  cookieState.session = null;
});
const setPendingSession = vi.fn(async (s: CheckoutSession) => {
  cookieState.pending = s;
});
const clearPendingSession = vi.fn(async () => {
  cookieState.pending = null;
});
const setConfirmationSession = vi.fn(async () => undefined);
const exchangeHandoff = vi.fn();
const placeCheckout = vi.fn();

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new RedirectSignal(to);
  },
}));
vi.mock('@/lib/session', async (importOriginal) => {
  const actual: Record<string, unknown> = await importOriginal();
  return {
    ...actual,
    getCheckoutSession: async () => cookieState.session,
    setCheckoutSession: (s: CheckoutSession) => setCheckoutSession(s),
    clearCheckoutSession: () => clearCheckoutSession(),
    getPendingSession: async () => cookieState.pending,
    setPendingSession: (s: CheckoutSession) => setPendingSession(s),
    clearPendingSession: () => clearPendingSession(),
    setConfirmationSession: (...args: unknown[]) => setConfirmationSession(...(args as [])),
  };
});
vi.mock('@/lib/api', () => ({
  exchangeHandoff: (...args: unknown[]) => exchangeHandoff(...args),
  placeCheckout: (...args: unknown[]) => placeCheckout(...args),
}));

const { startCheckout, placeOrder, cancelCheckout, confirmAccountSwitch, keepCurrentAccount } =
  await import('./actions.js');

const CART = '00000000-0000-0000-0000-0000000000c1';
const ADDRESS = '00000000-0000-0000-0000-0000000000a1';
const USER_A = '00000000-0000-4000-8000-0000000000e1';
const USER_B = '00000000-0000-4000-8000-0000000000e2';

async function run(fn: () => Promise<void>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof RedirectSignal) return err.to;
    throw err;
  }
  throw new Error('expected a redirect');
}

function form(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) fd.set(k, v);
  return fd;
}

async function sessionFor(
  handoff: string,
  cartId = CART,
  userId = USER_A,
): Promise<CheckoutSession> {
  return {
    accessToken: 'old-token',
    cartId,
    deliveryAddressId: ADDRESS,
    handoffDigest: await digestHandoff(handoff),
    driverTipCents: null,
    expiresAt: Date.now() + 600_000,
    userId,
  };
}

function exchanged(userId: string): Record<string, unknown> {
  return {
    accessToken: 'new-token',
    tokenType: 'Bearer',
    expiresInSeconds: 900,
    cartId: CART,
    deliveryAddressId: ADDRESS,
    driverTipCents: 700,
    userId,
  };
}

describe('startCheckout (L-9)', () => {
  beforeEach(() => {
    cookieState.session = null;
    cookieState.pending = null;
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('exchanges a new hand-off for the SAME user and replaces the session cookie', async () => {
    cookieState.session = await sessionFor('old-handoff', '00000000-0000-0000-0000-0000000000c9');
    exchangeHandoff.mockResolvedValue(exchanged(USER_A));
    const to = await run(() => startCheckout(form({ handoff: 'new-handoff' })));
    expect(to).toBe('/checkout/review');
    expect(exchangeHandoff).toHaveBeenCalledWith('new-handoff');
    expect(cookieState.session).toMatchObject({
      accessToken: 'new-token',
      cartId: CART,
      driverTipCents: 700,
      userId: USER_A,
      handoffDigest: await digestHandoff('new-handoff'),
    });
    expect(setPendingSession).not.toHaveBeenCalled();
  });

  it('sets the session directly when there is no existing session', async () => {
    exchangeHandoff.mockResolvedValue(exchanged(USER_B));
    const to = await run(() => startCheckout(form({ handoff: 'first-handoff' })));
    expect(to).toBe('/checkout/review');
    expect(cookieState.session).toMatchObject({ accessToken: 'new-token', userId: USER_B });
    expect(setPendingSession).not.toHaveBeenCalled();
  });

  it('does NOT replace the session for a DIFFERENT user: it asks for confirmation', async () => {
    const existing = await sessionFor('victim-handoff');
    cookieState.session = existing;
    exchangeHandoff.mockResolvedValue(exchanged(USER_B));
    const to = await run(() => startCheckout(form({ handoff: 'attacker-handoff' })));
    expect(to).toBe('/checkout/switch-account');
    // The victim's session is untouched until they confirm.
    expect(cookieState.session).toBe(existing);
    expect(setCheckoutSession).not.toHaveBeenCalled();
    expect(cookieState.pending).toMatchObject({
      accessToken: 'new-token',
      userId: USER_B,
      handoffDigest: await digestHandoff('attacker-handoff'),
    });
  });

  it('returns to the confirmation step on a reload of the pending hand-off', async () => {
    cookieState.session = await sessionFor('victim-handoff');
    cookieState.pending = await sessionFor('pending-handoff', CART, USER_B);
    const to = await run(() => startCheckout(form({ handoff: 'pending-handoff' })));
    expect(to).toBe('/checkout/switch-account');
    expect(exchangeHandoff).not.toHaveBeenCalled();
  });

  it('does not re-exchange the same hand-off (reload / double submit)', async () => {
    cookieState.session = await sessionFor('same-handoff');
    const to = await run(() => startCheckout(form({ handoff: 'same-handoff' })));
    expect(to).toBe('/checkout/review');
    expect(exchangeHandoff).not.toHaveBeenCalled();
  });

  it('clears the cookie when the exchange fails', async () => {
    cookieState.session = await sessionFor('old-handoff');
    exchangeHandoff.mockRejectedValue(new CheckoutError('EXCHANGE_FAILED', 'x', { status: 401 }));
    const to = await run(() => startCheckout(form({ handoff: 'bad-handoff' })));
    expect(to).toBe('/checkout/error?reason=EXCHANGE_FAILED');
    expect(cookieState.session).toBeNull();
    // The hand-off token itself is never logged.
    const logged = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(logged).not.toContain('bad-handoff');
  });
});

describe('account switch confirmation (L-9)', () => {
  beforeEach(() => {
    cookieState.session = null;
    cookieState.pending = null;
    vi.clearAllMocks();
  });

  it('confirming moves the pending session into place', async () => {
    cookieState.session = await sessionFor('victim-handoff');
    const pending = await sessionFor('new-handoff', CART, USER_B);
    cookieState.pending = pending;
    const to = await run(() => confirmAccountSwitch());
    expect(to).toBe('/checkout/review');
    expect(cookieState.session).toEqual(pending);
    expect(cookieState.pending).toBeNull();
  });

  it('confirming without a pending session changes nothing', async () => {
    const existing = await sessionFor('victim-handoff');
    cookieState.session = existing;
    const to = await run(() => confirmAccountSwitch());
    expect(to).toBe('/checkout');
    expect(cookieState.session).toBe(existing);
    expect(setCheckoutSession).not.toHaveBeenCalled();
  });

  it('confirming an expired pending session discards it', async () => {
    cookieState.pending = { ...(await sessionFor('new-handoff', CART, USER_B)), expiresAt: 1 };
    const to = await run(() => confirmAccountSwitch());
    expect(to).toBe('/checkout/error?reason=session');
    expect(cookieState.pending).toBeNull();
    expect(setCheckoutSession).not.toHaveBeenCalled();
  });

  it('keeping the current account discards the pending session', async () => {
    const existing = await sessionFor('victim-handoff');
    cookieState.session = existing;
    cookieState.pending = await sessionFor('new-handoff', CART, USER_B);
    const to = await run(() => keepCurrentAccount());
    expect(to).toBe('/checkout');
    expect(cookieState.session).toBe(existing);
    expect(cookieState.pending).toBeNull();
  });
});

describe('placeOrder (L-9)', () => {
  beforeEach(() => {
    cookieState.session = null;
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('redirects to a query-free confirmation and stores a read-only confirmation session', async () => {
    cookieState.session = await sessionFor('h');
    placeCheckout.mockResolvedValue({
      order: { id: '00000000-0000-0000-0000-0000000000f1', shortCode: 'ABC', totalCents: 100 },
      paymentIntent: { provider: 'aeropay', status: 'ok', amountCents: 100 },
    });
    const to = await run(() => placeOrder(form({ driverTipCents: '500' })));
    expect(to).toBe('/checkout/confirmation');
    expect(clearCheckoutSession).toHaveBeenCalled();
    expect(setConfirmationSession).toHaveBeenCalledWith(
      { accessToken: 'old-token', orderId: '00000000-0000-0000-0000-0000000000f1' },
      expect.any(Number),
    );
  });

  it('clears the session on a terminal failure (expired cart)', async () => {
    cookieState.session = await sessionFor('h');
    placeCheckout.mockRejectedValue(new CheckoutError('CHECKOUT_FAILED', 'x', { status: 410 }));
    const to = await run(() => placeOrder(form({ driverTipCents: '500' })));
    expect(to).toBe('/checkout/error?reason=cart');
    expect(cookieState.session).toBeNull();
  });

  it('keeps the session for a retryable failure', async () => {
    cookieState.session = await sessionFor('h');
    placeCheckout.mockRejectedValue(new CheckoutError('CHECKOUT_FAILED', 'x', { status: 502 }));
    const to = await run(() => placeOrder(form({ driverTipCents: '500' })));
    expect(to).toBe('/checkout/review?error=CHECKOUT_FAILED');
    expect(cookieState.session).not.toBeNull();
  });
});

describe('cancelCheckout', () => {
  it('clears the session', async () => {
    cookieState.session = await sessionFor('h');
    const to = await run(() => cancelCheckout());
    expect(to).toBe('/checkout/error?reason=cancelled');
    expect(cookieState.session).toBeNull();
  });
});
