import { describe, expect, it, vi } from 'vitest';
import { nonOverlappingTick } from './non-overlapping-tick.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeLogger(): { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  return { warn: vi.fn(), error: vi.fn() };
}

describe('nonOverlappingTick', () => {
  it('skips a tick that fires while the previous one is still running', async () => {
    const logger = makeLogger();
    const gate = deferred();
    const tick = vi.fn(() => gate.promise);
    const guarded = nonOverlappingTick('dispatch', logger, tick);

    guarded.run();
    guarded.run();
    guarded.run();

    expect(tick).toHaveBeenCalledTimes(1);
    expect(guarded.isRunning()).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[0]?.[0]).toMatchObject({
      job: 'dispatch',
      event: 'cron.tick_skipped_overlap',
    });

    gate.resolve();
    await guarded.idle();
    expect(guarded.isRunning()).toBe(false);

    guarded.run();
    expect(tick).toHaveBeenCalledTimes(2);
    await guarded.idle();
  });

  it('resets after a tick rejects and logs the escaped error', async () => {
    const logger = makeLogger();
    const tick = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new TypeError('boom'))
      .mockResolvedValueOnce(undefined);
    const guarded = nonOverlappingTick('payouts', logger, tick);

    guarded.run();
    await guarded.idle();
    expect(logger.error).toHaveBeenCalledWith(
      { job: 'payouts', err: 'boom' },
      'payouts: tick failed',
    );

    guarded.run();
    await guarded.idle();
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it('idle resolves immediately when nothing is running', async () => {
    const guarded = nonOverlappingTick('x', makeLogger(), () => Promise.resolve());
    await expect(guarded.idle()).resolves.toBeUndefined();
  });
});
