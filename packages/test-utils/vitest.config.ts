import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    // Postgres testcontainer boot + migrations (or a TEST_EXTERNAL_PG_ADMIN_URL
    // throwaway database) — same budget the db package uses.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
    // The default scenario runs the full seed, which seals Restricted columns.
    setupFiles: ['./test/column-protection-setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.ts'],
      // A user-provided `exclude` replaces Vitest's defaults, so tests are re-listed.
      exclude: ['src/**/*.test.ts', 'src/index.ts'],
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
