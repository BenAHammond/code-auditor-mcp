import { defineConfig } from 'vitest/config';

/** Opt-in stress tests (`pnpm run test:stress`): each holds GBs of memory. One worker. */
export default defineConfig({
  test: {
    env: { CODE_AUDITOR_CACHE_GC: 'off' },
    setupFiles: ['./test/hermetic/setup.ts'],
    sequence: { hooks: 'list' },
    globals: true,
    include: ['src/**/stress/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    maxWorkers: 1,
    minWorkers: 1,
    testTimeout: 120000,
  },
});
