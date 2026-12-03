import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type DispensaryMembership } from '../../lib/api/types.js';
import { InvitationsPanel } from './invitations-panel.js';

const replace = vi.fn();
const refresh = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, refresh }),
}));
vi.mock('next-auth/react', () => ({ signOut: vi.fn() }));

const ACTIVE: DispensaryMembership = {
  id: '01935f3d-0000-7000-8000-0000000000a1',
  displayName: 'North Loop',
  staffRole: 'budtender',
  acceptedAt: '2026-04-02T00:00:00.000+00:00',
  joinedAt: '2026-04-02T00:00:00.000+00:00',
};
const PENDING: DispensaryMembership = {
  id: '01935f3d-0000-7000-8000-0000000000b2',
  displayName: 'Uptown',
  staffRole: 'manager',
  acceptedAt: null,
  joinedAt: '2026-05-02T00:00:00.000+00:00',
};

describe('InvitationsPanel (C-6)', () => {
  beforeEach(() => {
    replace.mockReset();
    refresh.mockReset();
  });

  it('shows each membership with its acceptedAt status; only pending ones get Accept', () => {
    render(<InvitationsPanel email="a@x.test" memberships={[ACTIVE, PENDING]} accept={vi.fn()} />);
    expect(screen.getByText('North Loop')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('Invitation pending')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(1);
  });

  it('accepts by dispensary id and follows the reloaded session', async () => {
    const accept = vi.fn(async () => ({ ok: true as const, next: '/two-factor' as const }));
    const user = userEvent.setup();
    render(<InvitationsPanel email="a@x.test" memberships={[PENDING]} accept={accept} />);
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith('/two-factor');
    });
    expect(accept).toHaveBeenCalledWith(PENDING.id);
    expect(refresh).toHaveBeenCalled();
  });

  it('shows the failure message and stays put', async () => {
    const accept = vi.fn(async () => ({
      ok: false as const,
      code: 'NOT_FOUND',
      message: 'This invitation is no longer pending.',
    }));
    const user = userEvent.setup();
    render(<InvitationsPanel email="a@x.test" memberships={[PENDING]} accept={accept} />);
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer pending');
    expect(replace).not.toHaveBeenCalled();
  });

  it('prefers the contracts-doc dispensaryId/dispensaryName keys when present', () => {
    render(
      <InvitationsPanel
        email="a@x.test"
        memberships={[{ ...PENDING, dispensaryName: 'Uptown (DBA)', dispensaryId: PENDING.id }]}
        accept={vi.fn()}
      />,
    );
    expect(screen.getByText('Uptown (DBA)')).toBeInTheDocument();
  });
});
