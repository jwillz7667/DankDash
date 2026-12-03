/**
 * Sentry initializer — env-gated, ALS-tagged.
 *
 * No real DSN is exercised. The tests cover:
 *
 *  - With no DSN: returns the no-op handle so test runs never depend
 *    on a Sentry project.
 *  - With a DSN: returns an `initialized: true` handle whose
 *    `captureException` and `close` are real (no exception thrown).
 *
 *  - With a DSN and an in-memory transport: Restricted extras are
 *    scrubbed by beforeSend before the envelope reaches the transport
 *    (audit L-16). The scrubber itself is unit-tested in
 *    sentry-scrub.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { initSentry } from '../src/errors/sentry.js';

describe('initSentry', () => {
  it('returns a no-op handle when DSN is unset', () => {
    const handle = initSentry({
      serviceName: 'api',
      serviceVersion: '0.0.0',
      environment: 'test',
    });
    expect(handle.initialized).toBe(false);

    // Both methods must be callable and return resolved promises /
    // void — the no-op handle is the contract test runs depend on.
    handle.captureException(new Error('ignored'));
    return expect(handle.close(1)).resolves.toBe(true);
  });

  it('returns a no-op handle when DSN is an empty string', () => {
    const handle = initSentry({
      dsn: '',
      serviceName: 'api',
      serviceVersion: '0.0.0',
      environment: 'test',
    });
    expect(handle.initialized).toBe(false);
  });

  it('returns an initialized handle when DSN is set', async () => {
    // A syntactically-valid DSN that points nowhere. The `transport` test
    // seam replaces the SDK's default HTTP transport with an in-memory no-op
    // so this exercises the real `Sentry.init` path WITHOUT any outbound
    // network call. A real flush is non-deterministic and, behind a
    // TLS-intercepting egress proxy, rejects with a transport/cert error that
    // has nothing to do with the code under test. The no-op transport records
    // that `send` was invoked so the captureException → flush path is still
    // genuinely exercised.
    let sent = 0;
    const handle = initSentry({
      dsn: 'https://public@example.com/1',
      serviceName: 'api',
      serviceVersion: '1.2.3',
      environment: 'test',
      tracesSampleRate: 0,
      transport: () => ({
        send: () => {
          sent += 1;
          return Promise.resolve({ statusCode: 200 });
        },
        flush: () => Promise.resolve(true),
      }),
    });
    expect(handle.initialized).toBe(true);

    // captureException + close must not throw, and the queued event must
    // reach the (no-op) transport rather than vanishing.
    handle.captureException(new Error('test'), { foo: 'bar' });
    const closed = await handle.close(50);
    expect(typeof closed).toBe('boolean');
    expect(sent).toBeGreaterThan(0);
  });

  it('scrubs Restricted extras before the event reaches the transport', async () => {
    const envelopes: string[] = [];
    const handle = initSentry({
      dsn: 'https://public@example.com/1',
      serviceName: 'api',
      serviceVersion: '1.2.3',
      environment: 'test',
      transport: () => ({
        send: (envelope) => {
          envelopes.push(JSON.stringify(envelope));
          return Promise.resolve({ statusCode: 200 });
        },
        flush: () => Promise.resolve(true),
      }),
    });
    // Built at runtime so the ContextLines integration (which ships source
    // lines around the throw site) cannot echo the literal into the event.
    const dob = ['1990', '01', '15'].join('-');
    const ref = ['acct', 'secret', 'ref'].join('-');
    handle.captureException(new Error('scrub-me'), {
      requestId: 'req-1',
      dateOfBirth: dob,
      nested: { aeropayAccountRef: ref },
    });
    await handle.close(50);
    const body = envelopes.join('\n');
    expect(body).toContain('scrub-me');
    expect(body).toContain('req-1');
    expect(body).not.toContain(dob);
    expect(body).not.toContain(ref);
  });
});
