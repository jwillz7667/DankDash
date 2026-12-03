import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.ts'],
      // A user-provided `exclude` replaces Vitest's defaults, so tests are re-listed.
      // codegen.cli.ts is the build-time entry point (writes files on import);
      // its logic lives in codegen.ts, which is covered.
      exclude: ['src/**/*.test.ts', 'src/index.ts', 'src/codegen.cli.ts'],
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
