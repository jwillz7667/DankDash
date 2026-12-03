import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MAX_DISPENSARY_FUNDED_PERCENT, maxDispensaryFundedDiscountCents } from '@dankdash/pricing';
import { describe, expect, it, vi } from 'vitest';
import { PromotionEditor } from './promotion-editor.js';
import type {
  CreateVendorPromotionInput,
  VendorPromotion,
} from '../../lib/api/vendor-promotions.js';

const NOW = new Date(2026, 6, 2, 14, 30, 0, 0);
const NOW_ISO = NOW.toISOString();

function makePromotion(input: CreateVendorPromotionInput): VendorPromotion {
  return {
    id: '01935f3d-0000-7000-8000-000000000001',
    code: input.code,
    type: input.type,
    value: input.value,
    scope: 'dispensary',
    dispensaryId: '01935f3d-0000-7000-8000-0000000000aa',
    minSubtotalCents: input.minSubtotalCents ?? 0,
    maxDiscountCents: input.maxDiscountCents ?? null,
    startsAt: input.startsAt,
    endsAt: input.endsAt ?? null,
    maxRedemptions: input.maxRedemptions ?? null,
    maxRedemptionsPerUser: input.maxRedemptionsPerUser ?? 1,
    active: true,
    redemptionCount: 0,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };
}

function makeActions(create = vi.fn(async (i: CreateVendorPromotionInput) => makePromotion(i))): {
  create: typeof create;
} {
  return { create };
}

describe('PromotionEditor', () => {
  it('submits a percent promo with the seeded start time and parsed caps', async () => {
    const actions = makeActions();
    const onCreated = vi.fn();
    render(<PromotionEditor onClose={vi.fn()} onCreated={onCreated} actions={actions} now={NOW} />);

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'summer-10' } });
    fireEvent.change(screen.getByLabelText('Percent off (%)'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Max discount ($, optional)'), {
      target: { value: '20.00' },
    });
    fireEvent.change(screen.getByLabelText('Minimum subtotal ($, optional)'), {
      target: { value: '25' },
    });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    await waitFor(() => {
      expect(actions.create).toHaveBeenCalledTimes(1);
    });
    const payload = actions.create.mock.calls[0]?.[0];
    expect(payload).toEqual({
      code: 'SUMMER-10',
      type: 'percent',
      value: 10,
      minSubtotalCents: 2500,
      maxDiscountCents: 2000,
      startsAt: NOW_ISO,
      endsAt: null,
      maxRedemptions: null,
      maxRedemptionsPerUser: 1,
    });
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it('converts a fixed-amount dollar entry to integer cents and omits the percent cap', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'FIVEOFF' } });
    fireEvent.change(screen.getByTestId('promotion-editor-type'), {
      target: { value: 'fixed_amount' },
    });
    fireEvent.change(screen.getByLabelText('Amount off ($)'), { target: { value: '5.00' } });
    fireEvent.change(screen.getByLabelText('Minimum subtotal ($, optional)'), {
      target: { value: '25' },
    });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    await waitFor(() => {
      expect(actions.create).toHaveBeenCalledTimes(1);
    });
    const payload = actions.create.mock.calls[0]?.[0];
    expect(payload).toMatchObject({ type: 'fixed_amount', value: 500, minSubtotalCents: 2500 });
    expect(payload).not.toHaveProperty('maxDiscountCents');
  });

  it('blocks a fixed amount above the minimum subtotal less the platform fee', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    const cap = maxDispensaryFundedDiscountCents(2500);
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'TOOMUCH' } });
    fireEvent.change(screen.getByTestId('promotion-editor-type'), {
      target: { value: 'fixed_amount' },
    });
    fireEvent.change(screen.getByLabelText('Amount off ($)'), {
      target: { value: ((cap + 1) / 100).toFixed(2) },
    });
    fireEvent.change(screen.getByLabelText('Minimum subtotal ($, optional)'), {
      target: { value: '25' },
    });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    expect(await screen.findByTestId('promotion-editor-error')).toHaveTextContent(
      'at most $' + (cap / 100).toFixed(2),
    );
    expect(actions.create).not.toHaveBeenCalled();
  });

  it('accepts a fixed amount exactly at the cap', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    const cap = maxDispensaryFundedDiscountCents(2500);
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'ATCAP' } });
    fireEvent.change(screen.getByTestId('promotion-editor-type'), {
      target: { value: 'fixed_amount' },
    });
    fireEvent.change(screen.getByLabelText('Amount off ($)'), {
      target: { value: (cap / 100).toFixed(2) },
    });
    fireEvent.change(screen.getByLabelText('Minimum subtotal ($, optional)'), {
      target: { value: '25' },
    });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    await waitFor(() => {
      expect(actions.create).toHaveBeenCalledTimes(1);
    });
    expect(actions.create.mock.calls[0]?.[0]).toMatchObject({ value: cap });
  });

  it('blocks a fixed amount with no minimum subtotal', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'NOMIN' } });
    fireEvent.change(screen.getByTestId('promotion-editor-type'), {
      target: { value: 'fixed_amount' },
    });
    fireEvent.change(screen.getByLabelText('Amount off ($)'), { target: { value: '5.00' } });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    expect(await screen.findByTestId('promotion-editor-error')).toHaveTextContent(
      /minimum subtotal/i,
    );
    expect(actions.create).not.toHaveBeenCalled();
  });

  it('does not offer free delivery as a promo type', () => {
    render(
      <PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={makeActions()} now={NOW} />,
    );

    const options = Array.from(
      screen.getByTestId('promotion-editor-type').querySelectorAll('option'),
    ).map((o) => o.value);
    expect(options).toEqual(['percent', 'fixed_amount']);
  });

  it('blocks an invalid code without calling the API', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'AB' } });
    fireEvent.change(screen.getByLabelText('Percent off (%)'), { target: { value: '10' } });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    expect(await screen.findByTestId('promotion-editor-error')).toHaveTextContent(
      /Code must be 3–40 characters/i,
    );
    expect(actions.create).not.toHaveBeenCalled();
  });

  it('blocks a percent above the dispensary-funded cap', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BIG' } });
    fireEvent.change(screen.getByLabelText('Percent off (%)'), {
      target: { value: String(MAX_DISPENSARY_FUNDED_PERCENT + 1) },
    });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    expect(await screen.findByTestId('promotion-editor-error')).toHaveTextContent(
      'whole number from 1 to ' + String(MAX_DISPENSARY_FUNDED_PERCENT),
    );
    expect(actions.create).not.toHaveBeenCalled();
  });

  it('accepts a percent exactly at the cap', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'ATCAP' } });
    fireEvent.change(screen.getByLabelText('Percent off (%)'), {
      target: { value: String(MAX_DISPENSARY_FUNDED_PERCENT) },
    });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    await waitFor(() => {
      expect(actions.create).toHaveBeenCalledTimes(1);
    });
    expect(actions.create.mock.calls[0]?.[0]).toMatchObject({
      value: MAX_DISPENSARY_FUNDED_PERCENT,
    });
  });

  it('blocks a percent outside 1..100', async () => {
    const actions = makeActions();
    render(<PromotionEditor onClose={vi.fn()} onCreated={vi.fn()} actions={actions} now={NOW} />);

    fireEvent.change(screen.getByLabelText('Code'), { target: { value: 'BIG' } });
    fireEvent.change(screen.getByLabelText('Percent off (%)'), { target: { value: '150' } });
    fireEvent.click(screen.getByTestId('promotion-editor-save'));

    expect(await screen.findByTestId('promotion-editor-error')).toHaveTextContent(
      'whole number from 1 to ' + String(MAX_DISPENSARY_FUNDED_PERCENT),
    );
    expect(actions.create).not.toHaveBeenCalled();
  });
});
