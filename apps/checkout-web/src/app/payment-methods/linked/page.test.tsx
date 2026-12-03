import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { config } from '../../../middleware.js';
import PaymentMethodLinkedPage from './page.js';

describe('/payment-methods/linked (Aeropay return page)', () => {
  it('renders the return-to-app message without any session or request scope', () => {
    // Rendering outside a Next request proves the page touches no cookies or
    // headers: `cookies()` would throw here.
    render(<PaymentMethodLinkedPage />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Bank account linked');
    expect(screen.getByText(/return to the DankDash app/u)).toBeTruthy();
  });

  it('is covered by the CSP middleware matcher', () => {
    const [matcher] = config.matcher;
    if (matcher === undefined) throw new TypeError('middleware matcher missing');
    // Next matches the pattern against the full pathname.
    expect(new RegExp(`^${matcher}$`, 'u').test('/payment-methods/linked')).toBe(true);
  });
});
