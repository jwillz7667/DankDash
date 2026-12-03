import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StartForm, stripHandoffFromLocation } from './start-form.js';

describe('stripHandoffFromLocation (L-9)', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('removes the handoff token from the address bar and keeps other params', () => {
    window.history.replaceState(null, '', '/checkout?handoff=eyJsecret&utm=app#top');
    stripHandoffFromLocation(window);
    expect(window.location.pathname).toBe('/checkout');
    expect(window.location.search).toBe('?utm=app');
    expect(window.location.hash).toBe('#top');
    expect(window.location.href).not.toContain('eyJsecret');
  });

  it('strips the token on mount before submitting the exchange', () => {
    window.history.replaceState(null, '', '/checkout?handoff=eyJsecret');
    const submit = vi
      .spyOn(HTMLFormElement.prototype, 'requestSubmit')
      .mockImplementation(() => undefined);
    render(<StartForm handoff="eyJsecret" action={vi.fn()} />);
    expect(window.location.search).toBe('');
    expect(submit).toHaveBeenCalledTimes(1);
    submit.mockRestore();
  });
});
