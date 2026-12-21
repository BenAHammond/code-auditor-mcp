/**
 * Go reads of the test environment: Go 1.21's `testing.Testing()`, which
 * reports whether the program is a test binary. A `_test.go` file is a test
 * by the toolchain's own definition (`go build` never compiles it) and is not
 * read.
 */

import type { ASTNode } from '../types.js';
import type { TestEnvironmentRead } from '../../facts/shortcuts.js';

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
 * Every `testing.Testing()` call in one Go file, at most one per line.
 *
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param file - The file's path; a `_test.go` file yields none.
 * @returns The reads, in source order.
 */
export function goTestEnvironmentReads(root: ASTNode, source: string, file: string): TestEnvironmentRead[] {
  if (file.endsWith('_test.go')) return [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]).replace(/\s+/g, '');
  const collected = readCollector(source);
  const visit = (node: ASTNode): void => {
    if (node.type === 'call_expression' && text(node.children?.[0] ?? node) === 'testing.Testing') collected.at(node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return collected.reads();
}
