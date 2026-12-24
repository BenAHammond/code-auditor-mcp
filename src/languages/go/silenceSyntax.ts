/**
 * Go's answers to the silenced-check walk: golangci `nolintlint`
 * (`require-specific`) — `//nolint` must name the linters it silences — and
 * unconditional `t.Skip` calls in `_test.go` files.
 */
import type { ASTNode } from '../types.js';
import type { SilenceSyntax, SilencedCheck } from '../readers/silencedChecks.js';

const NOLINT_DIRECTIVE = /^\/\/\s*nolint(?::([\w,-]+))?(?=\s|$)/;

/** Go `testing.T` / `testing.B` methods that skip the running test. */
const GO_SKIPS = new Set(['Skip', 'Skipf', 'SkipNow']);

/**
 * Go skips added to a `_test.go` file: `t.Skip(...)`, `t.Skipf(...)`,
 * `t.SkipNow()` that run unconditionally. A skip under an `if` (the documented
 * `testing.Short()` idiom) or with a comment saying why is not reported.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param commentLines - The lines comments sit on.
 * @returns The unconditional skips.
 */
function goSkips(root: ASTNode, source: string, commentLines: ReadonlySet<number>): SilencedCheck[] {
  const out: SilencedCheck[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);
  const visit = (__node: ASTNode, __conditional: boolean): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [ASTNode, boolean][] = [[__node, __conditional]];
    while (__stack.length > 0) {
      const [node, conditional] = __stack.pop() as [ASTNode, boolean];
      const __next: [ASTNode, boolean][] = [];
      const __queue = (q0: ASTNode, q1: boolean): void => { __next.push([q0, q1]); };
      ((): void => {
        if (node.type === 'call_expression' && !conditional) {
          const callee = node.children?.[0];
          const method = callee?.type === 'selector_expression' ? callee.children?.[callee.children.length - 1] : undefined;
          const line = node.location.start.line;
          if (callee && method && GO_SKIPS.has(text(method)) && !commentLines.has(line) && !commentLines.has(line - 1)) {
            out.push({ line, column: node.location.start.column + 1, kind: 'skipped-test', construct: text(callee), missing: 'it skips the test unconditionally with no comment saying why' });
          }
        }
        for (const child of node.children ?? []) __queue(child, conditional || node.type === 'if_statement');
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  visit(root, false);
  return out;
}

/** Go's silence syntax: the reader picks it for files whose language is go. */
export const GO_SILENCE_SYNTAX: SilenceSyntax = {
  suppression(text) {
    const m = NOLINT_DIRECTIVE.exec(text);
    if (!m) return null;
    return m[1] === undefined
      ? { construct: '//nolint', missing: 'it names no linter, so it silences every check on the line' }
      : null;
  },
  statementSkips: (root, source, file, commentLines) => (file.endsWith('_test.go') ? goSkips(root, source, commentLines) : []),
};
