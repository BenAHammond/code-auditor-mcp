/**
 * TypeScript/JavaScript reads of the test environment: Jest's and Vitest's
 * documented markers. `NODE_ENV` (or Vite's `import.meta.env.MODE`) compared
 * with `"test"`, and `JEST_WORKER_ID`, `VITEST`, `VITEST_WORKER_ID`,
 * `VITEST_POOL_ID` (and `import.meta.env.VITEST`). `process.env.CI` is not
 * read: it means "on a CI machine", not "under test".
 */

import type { ASTNode } from '../types.js';
import type { TestEnvironmentRead } from '../../facts/shortcuts.js';

const MODE_READ = /^(?:process\.env\.NODE_ENV|process\.env\[(['"])NODE_ENV\1\]|import\.meta\.env\.(?:MODE|NODE_ENV))$/;
const RUNNER_MARKER = /^(?:process\.env\.(?:JEST_WORKER_ID|VITEST|VITEST_WORKER_ID|VITEST_POOL_ID)|process\.env\[(['"])(?:JEST_WORKER_ID|VITEST|VITEST_WORKER_ID|VITEST_POOL_ID)\1\]|import\.meta\.env\.VITEST)$/;
const EQUALITY = new Set(['===', '!==', '==', '!=']);

/** Collects at most one read per line, in source order. */
function readCollector(source: string): { at(n: ASTNode): void; reads(): TestEnvironmentRead[] } {
  const byLine = new Map<number, TestEnvironmentRead>();
  return {
    at(n) {
      const line = n.location.start.line;
      if (!byLine.has(line)) byLine.set(line, { line, column: n.location.start.column + 1, construct: source.slice(n.range[0], n.range[1]) });
    },
    reads: () => [...byLine.values()].sort((a, b) => a.line - b.line),
  };
}

/**
 * Every read of the test environment in one TypeScript/JavaScript file, at most one per line.
 *
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The reads, in source order.
 */
export function tsTestEnvironmentReads(root: ASTNode, source: string): TestEnvironmentRead[] {
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]).replace(/\s+/g, '');
  const isTestString = (n: ASTNode | undefined): boolean => !!n && n.type === 'string' && /^(['"])test\1$/.test(text(n));
  const collected = readCollector(source);
  const visit = (node: ASTNode): void => {
    if (node.type === 'binary_expression') {
      const [left, op, right] = node.children ?? [];
      if (op && EQUALITY.has(op.type) && left && right
        && ((MODE_READ.test(text(left)) && isTestString(right)) || (MODE_READ.test(text(right)) && isTestString(left)))) collected.at(node);
    } else if ((node.type === 'member_expression' || node.type === 'subscript_expression') && RUNNER_MARKER.test(text(node))) {
      collected.at(node);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return collected.reads();
}
