import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatSetupKey, TwoFactorPanel } from './two-factor-panel.js';

const signOut = vi.fn();
const replace = vi.fn();
const refresh = vi.fn();

vi.mock('next-auth/react', () => ({
  signOut: (...args: unknown[]) => signOut(...args),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, refresh }),
}));

const SETUP = {
  otpauthUrl:
    'otpauth://totp/DankDash:manager%40dankdash.com?secret=JBSWY3DPEHPK3PXP&issuer=DankDash',
  secretBase32: 'JBSWY3DPEHPK3PXP',
  expiresAt: '2026-12-02T12:10:00Z',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

interface FetchSpy {
  mockResolvedValueOnce: (value: Response) => unknown;
}

async function reachScanStep(fetchSpy: FetchSpy): Promise<void> {
  fetchSpy.mockResolvedValueOnce(json(200, SETUP));
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Current password'), 'hunter2!');
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByTestId('mfa-setup-key');
}

describe('TwoFactorPanel (C-5 enrollment)', () => {
  beforeEach(() => {
    signOut.mockReset();
    replace.mockReset();
    refresh.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders without a SessionProvider (no useSession)', () => {
    render(<TwoFactorPanel email="manager@dankdash.com" />);
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
  });

  it('starts setup with the password, then shows a QR code and the manual key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(<TwoFactorPanel email="manager@dankdash.com" />);
    await reachScanStep(fetchSpy);

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/portal/mfa/setup');
    expect(JSON.parse(String(init.body))).toEqual({ currentPassword: 'hunter2!' });
    expect(screen.getByTestId('mfa-setup-key')).toHaveTextContent('JBSW Y3DP EHPK 3PXP');
    const qr = await screen.findByRole('img', { name: /QR code/u });
    expect(qr.getAttribute('src')).toMatch(/^data:image\/svg\+xml/u);
  });

  it('shows a password error from the API and stays on step 1', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      json(403, { error: { code: 'CURRENT_PASSWORD_INVALID', message: 'no' } }),
    );
    const user = userEvent.setup();
    render(<TwoFactorPanel email="manager@dankdash.com" />);
    await user.type(screen.getByLabelText('Current password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/password didn’t match/u);
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
  });

  it('rejects a non-6-digit code before calling confirm', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(<TwoFactorPanel email="manager@dankdash.com" />);
    await reachScanStep(fetchSpy);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('6-digit code'), '123');
    await user.click(screen.getByRole('button', { name: 'Verify and finish' }));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent(/6-digit/u);
  });

  it('confirms the code and navigates to the dashboard', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(<TwoFactorPanel email="manager@dankdash.com" />);
    await reachScanStep(fetchSpy);
    fetchSpy.mockResolvedValueOnce(json(200, { ok: true }));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('6-digit code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and finish' }));

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/dashboard');
    });
    const [url, init] = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/portal/mfa/confirm');
    expect(JSON.parse(String(init.body))).toEqual({ code: '123456' });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('returns to the password step when the pending setup expired', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(<TwoFactorPanel email="manager@dankdash.com" />);
    await reachScanStep(fetchSpy);
    fetchSpy.mockResolvedValueOnce(
      json(409, { error: { code: 'MFA_ENROLLMENT_NOT_STARTED', message: 'expired' } }),
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('6-digit code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and finish' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired/u);
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('signs out back to /login', async () => {
    const user = userEvent.setup();
    render(<TwoFactorPanel email="manager@dankdash.com" />);
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(signOut).toHaveBeenCalledWith({ redirectTo: '/login' });
  });
});

describe('formatSetupKey', () => {
  it('groups the base32 key in fours and drops padding', () => {
    expect(formatSetupKey('JBSWY3DPEHPK3PXP==')).toBe('JBSW Y3DP EHPK 3PXP');
  });
});
