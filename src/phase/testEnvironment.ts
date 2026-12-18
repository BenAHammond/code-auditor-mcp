/**
 * Code that asks whether it is running under a test, so that it can behave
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
import type { ASTNode } from '../languages/types.js';

/** One read of the test environment in a file. */
export interface TestEnvironmentRead {
  line: number;
  column: number;
  /** The read as written, e.g. `process.env.NODE_ENV === 'test'`. */
  construct: string;
}

const MODE_READ = /^(?:process\.env\.NODE_ENV|process\.env\[(['"])NODE_ENV\1\]|import\.meta\.env\.(?:MODE|NODE_ENV))$/;
const RUNNER_MARKER = /^(?:process\.env\.(?:JEST_WORKER_ID|VITEST|VITEST_WORKER_ID|VITEST_POOL_ID)|process\.env\[(['"])(?:JEST_WORKER_ID|VITEST|VITEST_WORKER_ID|VITEST_POOL_ID)\1\]|import\.meta\.env\.VITEST)$/;
const EQUALITY = new Set(['===', '!==', '==', '!=']);

/**
 * Every read of the test environment in one parsed file, at most one per line.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @param file - The file's path; a Go `_test.go` file is a test and is not read.
 * @returns The reads, in source order.
 */
export function findTestEnvironmentReads(root: ASTNode, source: string, language: string, file = ''): TestEnvironmentRead[] {
  if (language === 'go' && file.endsWith('_test.go')) return [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]).replace(/\s+/g, '');
  const byLine = new Map<number, TestEnvironmentRead>();
  const at = (n: ASTNode): void => {
    const line = n.location.start.line;
    if (!byLine.has(line)) byLine.set(line, { line, column: n.location.start.column + 1, construct: source.slice(n.range[0], n.range[1]) });
  };
  const isTestString = (n: ASTNode | undefined): boolean => !!n && n.type === 'string' && /^(['"])test\1$/.test(text(n));

  const visit = (node: ASTNode): void => {
    if (language === 'go') {
      if (node.type === 'call_expression' && text(node.children?.[0] ?? node) === 'testing.Testing') at(node);
    } else if (node.type === 'binary_expression') {
      const [left, op, right] = node.children ?? [];
      if (op && EQUALITY.has(op.type) && left && right
        && ((MODE_READ.test(text(left)) && isTestString(right)) || (MODE_READ.test(text(right)) && isTestString(left)))) at(node);
    } else if ((node.type === 'member_expression' || node.type === 'subscript_expression') && RUNNER_MARKER.test(text(node))) {
      at(node);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return [...byLine.values()].sort((a, b) => a.line - b.line);
}
