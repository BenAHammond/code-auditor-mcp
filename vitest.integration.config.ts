import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    /** Cache GC deletes cache dirs; never in a test or a subprocess a test spawns. */
    env: { CODE_AUDITOR_CACHE_GC: 'off' },
    /** Each run's project indexes live in a per-run temp cache, never the user's real one. */
    globalSetup: ['./scripts/vitest-temp-cache.ts'],
    globals: true,
    include: ['src/**/integration/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Same rationale as vitest.config.ts: these tests each run a real
    // runAudit() (WASM + tree-sitter + Go subprocess) and can exceed 5000ms
    // under parallel load, flaking the `verify:close` gate.
    maxWorkers: 4,
    minWorkers: 1,
    testTimeout: 30000,
  },
});
