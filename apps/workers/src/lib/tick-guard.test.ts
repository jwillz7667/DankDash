import { type Logger } from '@dankdash/config';
import { describe, expect, it, vi } from 'vitest';
import { TickTracker, guardedTick } from './tick-guard.js';

function deferred(): { promise: Promise<string>; resolve: (v: string) => void } {
  let resolve: (v: string) => void = () => undefined;
  const promise = new Promise<string>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function logger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  return { warn: vi.fn() } as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
}

describe('TickTracker', () => {
  it('skips an overlapping run of the same job but not of another job', async () => {
    const tracker = new TickTracker();
    const first = deferred();
    const running = tracker.run('a', () => first.promise);
    expect(tracker.isRunning('a')).toBe(true);
    await expect(tracker.run('a', () => Promise.resolve('x'))).resolves.toEqual({
      ran: false,
      reason: 'overlap',
    });
    await expect(tracker.run('b', () => Promise.resolve('y'))).resolves.toEqual({
      ran: true,
      value: 'y',
    });
    first.resolve('done');
    await expect(running).resolves.toEqual({ ran: true, value: 'done' });
    expect(tracker.isRunning('a')).toBe(false);
  });

  it('releases the slot when a run rejects', async () => {
    const tracker = new TickTracker();
    await expect(tracker.run('a', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(tracker.isRunning('a')).toBe(false);
  });

  it('drain waits for in-flight runs and then refuses new ones', async () => {
    const tracker = new TickTracker();
    const d = deferred();
    void tracker.run('a', () => d.promise);
    const draining = tracker.drain(1_000);
    d.resolve('ok');
    await expect(draining).resolves.toEqual({ drained: true, pending: [] });
    await expect(tracker.run('a', () => Promise.resolve('late'))).resolves.toEqual({
      ran: false,
      reason: 'shutting_down',
    });
  });

  it('drain gives up at the deadline and names what is still running', async () => {
    const tracker = new TickTracker();
    void tracker.run('stuck', () => new Promise<never>(() => undefined));
    await expect(tracker.drain(10)).resolves.toEqual({ drained: false, pending: ['stuck'] });
  });

  it('drain resolves immediately with nothing in flight, even if a run rejects', async () => {
    const tracker = new TickTracker();
    await expect(tracker.drain(10)).resolves.toEqual({ drained: true, pending: [] });
    const other = new TickTracker();
    const failing = other.run('f', () => Promise.reject(new Error('x')));
    const drained = other.drain(1_000);
    await expect(failing).rejects.toThrow('x');
    await expect(drained).resolves.toEqual({ drained: true, pending: [] });
  });
});

describe('guardedTick', () => {
  it('logs a skipped overlap and routes errors to onError', async () => {
    const tracker = new TickTracker();
    const log = logger();
    const onError = vi.fn();
    const d = deferred();
    const first = guardedTick(tracker, 'job', log, () => d.promise, onError);
    await guardedTick(tracker, 'job', log, () => Promise.resolve('x'), onError);
    expect(log.warn).toHaveBeenCalledTimes(1);
    d.resolve('ok');
    await first;
    await guardedTick(tracker, 'job', log, () => Promise.reject(new Error('bad')), onError);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
