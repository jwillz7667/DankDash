/**
 * Unit tests for the TTL sweeper (audit M-12). The SQL predicates are
 * covered by the repository integration tests in packages/db; here we pin
 * that every table is swept with the same `now`, that one table's failure is
 * isolated, and the scheduler's wiring and re-entrancy guard.
 */
import { describe, expect, it, vi } from 'vitest';
import { runTtlSweeperJob, type TtlSweeperJobDeps } from './ttl-sweeper.job.js';

const scheduleMock = vi.fn();
vi.mock('node-cron', () => ({ schedule: scheduleMock }));

const { TTL_SWEEPER_CRON_EXPRESSION, createTtlSweeperTick, scheduleTtlSweeperJob } =
  await import('./ttl-sweeper.scheduler.js');

interface CapturedLog {
  readonly level: 'info' | 'warn' | 'error';
  readonly fields: Record<string, unknown>;
  readonly message: string;
}

function makeLogger(logs: CapturedLog[]): TtlSweeperJobDeps['logger'] {
  const logger = {
    child: (): unknown => logger,
    info: (fields: Record<string, unknown>, message: string): void => {
      logs.push({ level: 'info', fields, message });
    },
    warn: (fields: Record<string, unknown>, message: string): void => {
      logs.push({ level: 'warn', fields, message });
    },
    error: (fields: Record<string, unknown>, message: string): void => {
      logs.push({ level: 'error', fields, message });
    },
  };
  return logger as unknown as TtlSweeperJobDeps['logger'];
}

const NOW = new Date('2026-12-02T18:00:00.000Z');

function makeDeps(overrides: Partial<TtlSweeperJobDeps> = {}): {
  deps: TtlSweeperJobDeps;
  calls: { table: string; now: Date }[];
  logs: CapturedLog[];
} {
  const calls: { table: string; now: Date }[] = [];
  const logs: CapturedLog[] = [];
  const sweeper =
    (table: string, n: number) =>
    (now: Date): Promise<number> => {
      calls.push({ table, now });
      return Promise.resolve(n);
    };
  return {
    deps: {
      carts: { deleteExpired: sweeper('carts', 3) },
      sessions: { deleteExpired: sweeper('sessions', 5) },
      passwordResetTokens: { deleteExpired: sweeper('password_reset_tokens', 1) },
      logger: makeLogger(logs),
      ...overrides,
    },
    calls,
    logs,
  };
}

describe('runTtlSweeperJob', () => {
  it('sweeps carts, sessions and password reset tokens with the same now', async () => {
    const { deps, calls } = makeDeps();

    const summary = await runTtlSweeperJob({ now: NOW, deps });

    expect(calls).toEqual([
      { table: 'carts', now: NOW },
      { table: 'sessions', now: NOW },
      { table: 'password_reset_tokens', now: NOW },
    ]);
    expect(summary).toEqual({
      deleted: { carts: 3, sessions: 5, password_reset_tokens: 1 },
      failed: [],
    });
  });

  it('isolates a failing table, logs it, and still sweeps the rest', async () => {
    const { deps, calls, logs } = makeDeps({
      sessions: { deleteExpired: () => Promise.reject(new Error('lock timeout')) },
    });

    const summary = await runTtlSweeperJob({ now: NOW, deps });

    expect(summary.failed).toEqual(['sessions']);
    expect(summary.deleted).toEqual({ carts: 3, password_reset_tokens: 1 });
    expect(calls.map((c) => c.table)).toEqual(['carts', 'password_reset_tokens']);
    const errors = logs.filter((l) => l.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.fields).toMatchObject({ table: 'sessions', err: 'lock timeout' });
  });
});

describe('TTL sweeper scheduler', () => {
  it('registers a 15-minute cron', () => {
    scheduleMock.mockReset();
    scheduleMock.mockReturnValue({ stop: vi.fn() });
    const { deps } = makeDeps();

    scheduleTtlSweeperJob(deps);

    expect(TTL_SWEEPER_CRON_EXPRESSION).toBe('*/15 * * * *');
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock.mock.calls[0]?.[0]).toBe('*/15 * * * *');
  });

  it('skips a tick while the previous one is still running', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const { deps, logs } = makeDeps({
      carts: {
        deleteExpired: async (): Promise<number> => {
          started += 1;
          await gate;
          return 0;
        },
      },
    });
    const tick = createTtlSweeperTick(deps);

    const first = tick();
    await tick();
    release();
    await first;

    expect(started).toBe(1);
    expect(logs.some((l) => l.level === 'warn')).toBe(true);
    await tick();
    expect(started).toBe(2);
  });

  it('logs an orchestration failure instead of throwing', async () => {
    const logs: CapturedLog[] = [];
    const brokenLogger = {
      child: (): never => {
        throw new TypeError('logger broken');
      },
      warn: vi.fn(),
      info: vi.fn(),
      error: (fields: Record<string, unknown>, message: string): void => {
        logs.push({ level: 'error', fields, message });
      },
    } as unknown as TtlSweeperJobDeps['logger'];
    const { deps } = makeDeps({ logger: brokenLogger });

    await expect(createTtlSweeperTick(deps)()).resolves.toBeUndefined();
    expect(logs[0]?.message).toBe('ttl sweeper orchestration failed');
  });
});
