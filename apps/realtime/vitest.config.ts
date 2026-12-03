import { defineConfig } from 'vitest/config';

// Realtime suite spins one Redis testcontainer per process via globalSetup
// and reuses it across every spec file (singleFork). XADD/XREADGROUP
// state is namespaced per-suite via the consumer-group name so individual
// tests do not interfere — see test/harness.ts.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    globalSetup: ['./test/global-setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.ts'],
      // A user-provided `exclude` replaces Vitest's defaults, so the test
      // files are re-listed here or they would be measured as source.
      exclude: [
        'src/**/*.test.ts',
        // Process bootstrap (env, OTel SDK, listen); exercised by a running
        // deployment, while server.ts itself is covered by the harness.
        'src/main.ts',
        'src/tracing.ts',
      ],
      thresholds: {
        // CLAUDE.md: "other services target 80%".
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 80,
      },
    },
  },
});
