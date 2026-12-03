import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Include both unit tests colocated with source under src/jobs/**/*.test.ts
    // and integration suites under test/integration/**/*.test.ts. The
    // globalSetup below boots a single Postgres+PostGIS testcontainer when
    // any test file in the run pulls TEST_DATABASE_URL — unit-only runs
    // pay no boot cost because they never touch the env var.
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    // Container boot + migrations land in 10–15s cold; mirror the budget the
    // db + api packages use so CI behaves consistently across pulls.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    globalSetup: ['./test/global-setup.ts'],
    // Repositories seal Restricted columns (migration 0034); mirror main()'s
    // installColumnProtection with fixed test keys in every test file.
    setupFiles: ['./test/column-protection-setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.ts'],
      // A user-provided `exclude` replaces Vitest's defaults, so the test
      // files are re-listed here or they would be measured as source.
      exclude: [
        'src/**/*.test.ts',
        // Process bootstrap: wires env, pools and cron, exercised only by a
        // running deployment, never by a unit or integration test.
        'src/main.ts',
        'src/tracing.ts',
        // Barrel re-exports only; no executable logic.
        'src/**/index.ts',
      ],
      thresholds: {
        // CLAUDE.md: "other services target 80%".
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 80,
        // Payout money movement shares the payments 100% line mandate with
        // apps/api's payments module (same shape as that glob: branches are
        // not pinned, defensive provider-payload guards are unreachable).
        'src/jobs/payouts/**/*.ts': {
          lines: 100,
          statements: 100,
          functions: 100,
        },
        'src/jobs/payout-reconciliation/**/*.ts': {
          lines: 100,
          statements: 100,
          functions: 100,
        },
      },
    },
  },
});
