/**
 * The `test-environment` reader: code that asks whether it is running under a test, so that it can behave
 * differently there. Each read is a test runner's own documented marker:
 *
 * - Jest and Vitest set `NODE_ENV` to `"test"`: a comparison of
 *   `process.env.NODE_ENV` (or Vite's `import.meta.env.MODE`) with `"test"`.
 * - Jest sets `JEST_WORKER_ID` in every worker; Vitest sets `VITEST`,
 *   `VITEST_WORKER_ID` and `VITEST_POOL_ID` (and `import.meta.env.VITEST`).
 * - Go 1.21's `testing.Testing()` reports whether the program is a test binary.
 *
 * `process.env.CI` is not read: it means "on a CI machine", which production
 * builds read legitimately, and no runner defines it as "under test". A Go
 * `_test.go` file is a test by the toolchain's own definition (`go build`
 * never compiles it) and is not read; other test files are excluded by the
 * project's configured paths.
 */

import type { ASTNode, LanguageAdapter } from '../types.js';
import type { TestEnvironmentRead } from '../../facts/shortcuts.js';
import { vocabularyOf } from '../vocabulary.js';

/**
 * Every read of the test environment in one parsed file, at most one per line,
 * by the file's language reader (a language without its own reads the
 * TypeScript markers).
 *
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param adapter - The file's language adapter.
 * @param file - The file's path.
 * @returns The reads, in source order.
 */
export function findTestEnvironmentReads(root: ASTNode, source: string, adapter: LanguageAdapter, file = ''): TestEnvironmentRead[] {
  return vocabularyOf(adapter, 'testEnvironment')(root, source, file);
}


