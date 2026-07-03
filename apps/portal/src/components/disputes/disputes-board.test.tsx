import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { type VendorDisputeSummary } from '../../lib/api/vendor-disputes.js';
import type { DisputeActions } from '../../lib/disputes/disputes-actions.js';
import { DisputesBoard } from './disputes-board.js';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

function makeDispute(overrides: Partial<VendorDisputeSummary> = {}): VendorDisputeSummary {
  return {
    id: 'd1',
    orderId: 'o1',
    dispensaryId: 'disp1',
    openedByUserId: 'u1',
    category: 'missing_item',
    description: 'A pre-roll was missing.',
    status: 'open',
    resolutionNote: null,
    resolutionRefundId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    createdAt: '2026-07-02T12:00:00.000Z',
    updatedAt: '2026-07-02T12:00:00.000Z',
    orderShortCode: 'ABC123',
    orderTotalCents: 6_499,
    orderDeliveredAt: '2026-07-02T06:00:00.000Z',
    ...overrides,
  };
}

function buildActions(overrides: Partial<DisputeActions> = {}): DisputeActions {
  return {
    resolve: vi.fn(async () => makeDispute({ status: 'resolved_refund' })),
    ...overrides,
  };
}

describe('DisputesBoard', () => {
  it('renders an empty state when there are no disputes', () => {
    render(<DisputesBoard disputes={[]} actions={buildActions()} />);
    expect(screen.getByText('No disputes')).toBeInTheDocument();
  });

  it('lists open disputes with the order code and reason', () => {
    render(<DisputesBoard disputes={[makeDispute()]} actions={buildActions()} />);
    expect(screen.getByText('ABC123')).toBeInTheDocument();
    expect(screen.getByText('Missing item')).toBeInTheDocument();
  });

  it('resolves with a refund pre-filled to the order total', async () => {
    const actions = buildActions();
    render(<DisputesBoard disputes={[makeDispute()]} actions={actions} />);

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Refund amount in dollars')).toHaveValue('64.99');

    fireEvent.click(screen.getByRole('button', { name: 'Issue refund' }));

    await waitFor(() => {
      expect(actions.resolve).toHaveBeenCalledWith('o1', {
        resolution: 'refund',
        refundAmountCents: 6_499,
      });
    });
  });

  it('requires a note before a no-action resolution can be submitted', async () => {
    const actions = buildActions();
    render(<DisputesBoard disputes={[makeDispute()]} actions={actions} />);

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    fireEvent.click(screen.getByRole('button', { name: 'No action' }));

    const submit = screen.getByRole('button', { name: 'Close dispute' });
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText(/Explain why no refund/i), {
      target: { value: 'Reviewed photos; order was complete.' },
    });
    expect(submit).not.toBeDisabled();

    fireEvent.click(submit);
    await waitFor(() => {
      expect(actions.resolve).toHaveBeenCalledWith('o1', {
        resolution: 'no_action',
        resolutionNote: 'Reviewed photos; order was complete.',
      });
    });
  });

  it('surfaces a resolve failure without closing the dialog', async () => {
    const actions = buildActions({
      resolve: vi.fn(async () => {
        throw new Error('Refund provider unavailable');
      }),
    });
    render(<DisputesBoard disputes={[makeDispute()]} actions={actions} />);

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    fireEvent.click(screen.getByRole('button', { name: 'Issue refund' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Refund provider unavailable');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
