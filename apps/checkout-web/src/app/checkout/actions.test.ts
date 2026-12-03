import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckoutError } from '@/lib/errors';
import { digestHandoff, type CheckoutSession } from '@/lib/session';

class RedirectSignal extends Error {
  constructor(public readonly to: string) {
    super(`redirect:${to}`);
  }
}

const cookieState: { session: CheckoutSession | null } = { session: null };
const setCheckoutSession = vi.fn(async (s: CheckoutSession) => {
  cookieState.session = s;
});
const clearCheckoutSession = vi.fn(async () => {
  cookieState.session = null;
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
    setConfirmationSession: (...args: unknown[]) => setConfirmationSession(...(args as [])),
  };
});
vi.mock('@/lib/api', () => ({
  exchangeHandoff: (...args: unknown[]) => exchangeHandoff(...args),
  placeCheckout: (...args: unknown[]) => placeCheckout(...args),
}));

const { startCheckout, placeOrder, cancelCheckout } = await import('./actions.js');

const CART = '00000000-0000-0000-0000-0000000000c1';
const ADDRESS = '00000000-0000-0000-0000-0000000000a1';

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

async function sessionFor(handoff: string, cartId = CART): Promise<CheckoutSession> {
  return {
    accessToken: 'old-token',
    cartId,
    deliveryAddressId: ADDRESS,
    handoffDigest: await digestHandoff(handoff),
    driverTipCents: null,
    expiresAt: Date.now() + 600_000,
  };
}

describe('startCheckout (L-9)', () => {
  beforeEach(() => {
    cookieState.session = null;
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('exchanges a new hand-off and REPLACES an existing session cookie', async () => {
    cookieState.session = await sessionFor('old-handoff', '00000000-0000-0000-0000-0000000000c9');
    exchangeHandoff.mockResolvedValue({
      accessToken: 'new-token',
      tokenType: 'Bearer',
      expiresInSeconds: 900,
      cartId: CART,
      deliveryAddressId: ADDRESS,
      driverTipCents: 700,
    });
    const to = await run(() => startCheckout(form({ handoff: 'new-handoff' })));
    expect(to).toBe('/checkout/review');
    expect(exchangeHandoff).toHaveBeenCalledWith('new-handoff');
    expect(cookieState.session).toMatchObject({
      accessToken: 'new-token',
      cartId: CART,
      driverTipCents: 700,
      handoffDigest: await digestHandoff('new-handoff'),
    });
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
