/**
 * Seed environment guard (audit L-2).
 *
 * The seed TRUNCATEs every domain table. It used to refuse only
 * NODE_ENV=production, so a staging (or unset NODE_ENV) database pointed at
 * by a stray DATABASE_URL would be wiped. The seed now runs only when BOTH:
 *   - NODE_ENV is exactly `development` or `test` (an allowlist, so unset /
 *     `staging` / typos fail closed), and
 *   - `DANKDASH_ALLOW_SEED=1` is set explicitly for this invocation.
 *
 * `seed()` itself re-checks the NODE_ENV half before truncating, so a
 * programmatic caller cannot bypass the CLI guard by importing `seed`.
 */
import { ConfigError } from '@dankdash/types';

export const SEED_ALLOWED_NODE_ENVS: readonly string[] = ['development', 'test'];

export interface SeedGuardEnv {
  readonly NODE_ENV?: string | undefined;
  readonly DANKDASH_ALLOW_SEED?: string | undefined;
}

/** Throws ConfigError unless NODE_ENV is development/test. */
export function assertSeedNodeEnv(env: SeedGuardEnv): void {
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv === undefined || !SEED_ALLOWED_NODE_ENVS.includes(nodeEnv)) {
    throw new ConfigError(
      'CONFIG_INVALID',
      `seed refuses to run with NODE_ENV=${nodeEnv ?? '(unset)'}; allowed: ${SEED_ALLOWED_NODE_ENVS.join(', ')}`,
      { nodeEnv: nodeEnv ?? null },
    );
  }
}

/** Full CLI guard: NODE_ENV allowlist plus the explicit opt-in flag. */
export function assertSeedAllowed(env: SeedGuardEnv): void {
  assertSeedNodeEnv(env);
  if (env.DANKDASH_ALLOW_SEED !== '1') {
    throw new ConfigError(
      'CONFIG_MISSING',
      'seed is destructive and requires DANKDASH_ALLOW_SEED=1 to be set explicitly',
      { allowSeed: env.DANKDASH_ALLOW_SEED ?? null },
    );
  }
}
