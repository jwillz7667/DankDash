/**
 * The scrubbing hooks `initSentry` installs (audit L-16), driven directly so
 * every event kind (error, transaction, breadcrumb) is proven to pass through
 * the scrubber and pick up the request-context tags.
 */
import { type Breadcrumb, type ErrorEvent, type NodeOptions } from '@sentry/node';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithRequestContext } from '../src/context/als.js';
import { SENTRY_CENSOR } from '../src/errors/scrub.js';

const initMock = vi.fn<(options: NodeOptions) => void>();

vi.mock('@sentry/node', () => ({
  init: initMock,
  captureException: vi.fn(),
  close: vi.fn(() => Promise.resolve(true)),
}));

const { initSentry } = await import('../src/errors/sentry.js');

function installedOptions(): NodeOptions {
  initMock.mockReset();
  initSentry({
    dsn: 'https://public@example.com/1',
    serviceName: 'api',
    serviceVersion: '1.0.0',
    environment: 'test',
  });
  const options = initMock.mock.calls[0]?.[0];
  if (options === undefined) throw new TypeError('Sentry.init was not called');
  return options;
}

const HINT = {};

describe('initSentry hooks', () => {
  let options: NodeOptions;

  beforeEach(() => {
    options = installedOptions();
  });

  it('defaults the trace sample rate to zero and never sends default PII', () => {
    expect(options.tracesSampleRate).toBe(0);
    expect(options.sendDefaultPii).toBe(false);
    expect(options.transport).toBeUndefined();
  });

  it('scrubs breadcrumbs', () => {
    const crumb: Breadcrumb = { message: 'GET /x?token=abc', data: { password: 'p' } };
    expect(options.beforeBreadcrumb?.(crumb, HINT)).toEqual({
      message: `GET /x?${SENTRY_CENSOR}`,
      data: { password: SENTRY_CENSOR },
    });
  });

  it('scrubs transactions', () => {
    type Transaction = Parameters<NonNullable<NodeOptions['beforeSendTransaction']>>[0];
    const event = {
      type: 'transaction',
      extra: { dateOfBirth: '1990-01-01' },
    } as unknown as Transaction;
    const out = options.beforeSendTransaction?.(event, HINT) as Transaction;
    expect(out.extra).toEqual({ dateOfBirth: SENTRY_CENSOR });
  });

  it('scrubs an error event and leaves tags alone outside a request', () => {
    const event = { message: 'boom', extra: { password: 'x' } } as unknown as ErrorEvent;
    const out = options.beforeSend?.(event, HINT) as unknown as ErrorEvent;
    expect(out.extra).toEqual({ password: SENTRY_CENSOR });
    expect(out.tags).toBeUndefined();
  });

  it('tags an error event with the full request context', () => {
    const out = runWithRequestContext(
      { requestId: 'req-1', traceId: 't-1', userId: 'u-1', dispensaryId: 'd-1' },
      () => options.beforeSend?.({ tags: { route: '/v1/x' } } as unknown as ErrorEvent, HINT),
    ) as unknown as ErrorEvent;
    expect(out.tags).toEqual({
      route: '/v1/x',
      request_id: 'req-1',
      trace_id: 't-1',
      user_id: 'u-1',
      dispensary_id: 'd-1',
    });
  });

  it('tags only the request id when nothing else is known', () => {
    const out = runWithRequestContext({ requestId: 'req-2' }, () =>
      options.beforeSend?.({} as unknown as ErrorEvent, HINT),
    ) as unknown as ErrorEvent;
    expect(out.tags).toEqual({ request_id: 'req-2' });
  });
});

describe('initSentry handle', () => {
  it('captures with and without extra context', async () => {
    const sentry = await import('@sentry/node');
    const handle = initSentry({
      dsn: 'https://public@example.com/1',
      serviceName: 'api',
      serviceVersion: '1.0.0',
      environment: 'test',
    });
    const err = new SyntaxError('x');
    handle.captureException(err);
    handle.captureException(err, { orderId: 'o-1' });
    expect(vi.mocked(sentry.captureException).mock.calls).toEqual([
      [err, undefined],
      [err, { extra: { orderId: 'o-1' } }],
    ]);
  });
});
