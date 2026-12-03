import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Brand } from './brand.js';

describe('Brand', () => {
  it('renders the word-mark with a decorative dot hidden from assistive tech', () => {
    const { container } = render(<Brand />);
    expect(screen.getByText('DankDash')).toBeTruthy();
    expect(container.querySelector('.brand-dot')?.getAttribute('aria-hidden')).toBe('true');
  });
});
