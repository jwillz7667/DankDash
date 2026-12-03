import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckoutSession } from '@/lib/session';

class RedirectSignal extends Error {
  constructor(public readonly to: string) {
    super(`redirect:${to}`);
  }
}

const state: { session: CheckoutSession | null; pending: CheckoutSession | null } = {
  session: null,
  pending: null,
};

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new RedirectSignal(to);
  },
}));
vi.mock('@/lib/session', () => ({
  getCheckoutSession: async () => state.session,
  getPendingSession: async () => state.pending,
}));
vi.mock('@/app/checkout/actions', () => ({
  confirmAccountSwitch: vi.fn(),
  keepCurrentAccount: vi.fn(),
}));

const { default: SwitchAccountPage } = await import('./page.js');

const SESSION: CheckoutSession = {
  accessToken: 'header.payload.sig',
  cartId: '00000000-0000-0000-0000-0000000000c1',
  deliveryAddressId: '00000000-0000-0000-0000-0000000000a1',
  handoffDigest: 'a'.repeat(64),
  driverTipCents: null,
  expiresAt: 1_900_000_000_000,
  userId: '00000000-0000-4000-8000-0000000000e1',
};

describe('SwitchAccountPage (L-9)', () => {
  beforeEach(() => {
    state.session = null;
    state.pending = null;
  });

  it('redirects to the entry page when nothing is pending', async () => {
    await expect(SwitchAccountPage()).rejects.toMatchObject({ to: '/checkout' });
  });

  it('asks the customer to confirm, with no auto-submitting form', async () => {
    state.session = SESSION;
    state.pending = { ...SESSION, userId: '00000000-0000-4000-8000-0000000000e2' };
    const { container } = render(await SwitchAccountPage());

    expect(
      screen.getByRole('heading', { name: /about to continue as a different account/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue as the other account' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Keep my current checkout' })).toBeVisible();
    // No hidden hand-off field and no script: the switch needs a real click.
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
  });
});
