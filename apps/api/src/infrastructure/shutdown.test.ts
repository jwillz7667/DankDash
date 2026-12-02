import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { installApiShutdown } from './shutdown.js';

interface Harness {
  readonly events: string[];
  readonly handlers: Map<NodeJS.Signals, () => void>;
  readonly exits: number[];
}

function harness(): Harness {
  return { events: [], handlers: new Map(), exits: [] };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const logger = pino({ level: 'silent' });

describe('installApiShutdown', () => {
  it('drains the app fully before flushing telemetry, then exits 0 on SIGTERM', async () => {
    const h = harness();
    const close = deferred();
    const handle = installApiShutdown({
      app: {
        close: async () => {
          h.events.push('close:start');
          await close.promise;
          h.events.push('close:end');
        },
      },
      otelShutdown: () => {
        h.events.push('otel');
        return Promise.resolve();
      },
      sentryClose: () => {
        h.events.push('sentry');
        return Promise.resolve(true);
      },
      logger,
      registerSignal: (sig, fn) => h.handlers.set(sig, fn),
      exit: (code) => h.exits.push(code),
    });

    const done = handle.shutdown('SIGTERM');
    // An in-flight request is still draining: nothing else may run yet.
    await Promise.resolve();
    expect(h.events).toEqual(['close:start']);
    expect(h.exits).toEqual([]);

    close.resolve();
    await done;
    expect(h.events).toEqual(['close:start', 'close:end', 'otel', 'sentry']);
    expect(h.exits).toEqual([0]);
  });

  it('registers SIGTERM and SIGINT and ignores a repeated signal', async () => {
    const h = harness();
    let closes = 0;
    installApiShutdown({
      app: {
        close: () => {
          closes += 1;
          return Promise.resolve();
        },
      },
      otelShutdown: () => Promise.resolve(),
      logger,
      registerSignal: (sig, fn) => h.handlers.set(sig, fn),
      exit: (code) => h.exits.push(code),
    });
    expect([...h.handlers.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']);
    h.handlers.get('SIGINT')?.();
    h.handlers.get('SIGTERM')?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(closes).toBe(1);
    expect(h.exits).toEqual([1]);
  });

  it('bounds a wedged drain, still flushes telemetry, and exits non-zero', async () => {
    const h = harness();
    const handle = installApiShutdown({
      app: { close: () => new Promise<void>(() => undefined) },
      otelShutdown: () => {
        h.events.push('otel');
        return Promise.resolve();
      },
      logger,
      drainTimeoutMs: 5,
      registerSignal: () => undefined,
      exit: (code) => h.exits.push(code),
    });
    await handle.shutdown('SIGTERM');
    expect(h.events).toEqual(['otel']);
    expect(h.exits).toEqual([1]);
  });

  it('exits non-zero when app.close rejects, after flushing', async () => {
    const h = harness();
    const handle = installApiShutdown({
      app: { close: () => Promise.reject(new TypeError('pool already ended')) },
      otelShutdown: () => {
        h.events.push('otel');
        return Promise.resolve();
      },
      logger,
      registerSignal: () => undefined,
      exit: (code) => h.exits.push(code),
    });
    await handle.shutdown('SIGTERM');
    expect(h.events).toEqual(['otel']);
    expect(h.exits).toEqual([1]);
  });

  it('still exits when the telemetry flush throws or hangs', async () => {
    const h = harness();
    const throwing = installApiShutdown({
      app: { close: () => Promise.resolve() },
      otelShutdown: () => Promise.reject(new TypeError('exporter down')),
      logger,
      registerSignal: () => undefined,
      exit: (code) => h.exits.push(code),
    });
    await throwing.shutdown('SIGTERM');
    const hanging = installApiShutdown({
      app: { close: () => Promise.resolve() },
      otelShutdown: () => new Promise<void>(() => undefined),
      logger,
      flushTimeoutMs: 5,
      registerSignal: () => undefined,
      exit: (code) => h.exits.push(code),
    });
    await hanging.shutdown('SIGTERM');
    expect(h.exits).toEqual([0, 0]);
  });
});
