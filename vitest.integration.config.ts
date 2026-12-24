import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    /** Cache GC deletes cache dirs; never in a test or a subprocess a test spawns. */
    env: { CODE_AUDITOR_CACHE_GC: 'off' },
    /** Every test runs on an in-memory overlay filesystem: reads fall through, writes never reach disk. */
    setupFiles: ['./test/hermetic/setup.ts'],
    /** Hooks run in declaration order: init (parsers) before the fixture audit that needs it. */
    sequence: { hooks: 'list' },
    globals: true,
    include: ['src/**/integration/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Same rationale as vitest.config.ts: these tests each run a real
    // runAudit() (WASM + tree-sitter + Go subprocess) and can exceed 5000ms
    // under parallel load, flaking the `verify:close` gate.
    // Tests hold their files and indexes in memory (test/hermetic); two workers keep
    // peak RSS near ~1.3 GB on a 16 GB machine (heaviest file: ~650 MB alone).
    /** Child processes, not worker threads: a worker thread's stack is 4 MB, the
     *  CLI's ~1 MB, so a recursive walk that overflows on a deep file in real
     *  runs passed here (a 20,000-term chain). Forks run with the CLI's stack. */
    pool: 'forks',
    maxWorkers: 2,
    minWorkers: 1,
    testTimeout: 30000,
  },
});
