/**
 * Constructs that silence a check: a focused or skipped test, a type-checker
 * or linter suppression. Each is judged by the authority that defines it, in
 * its "allowed with a description" mode:
 *
 * - ESLint `no-only-tests` / jest `no-focused-tests`: a focused test
 *   (`it.only`, `fit`, `fdescribe`) is never committed on purpose.
 * - jest `no-disabled-tests`: a skipped test (`it.skip`, `xit`, `xdescribe`);
 *   accepted here when a comment on its line or the line above says why.
 * - `@typescript-eslint/ban-ts-comment` (`allow-with-description`,
 *   `minimumDescriptionLength: 3`): `@ts-ignore` / `@ts-expect-error` /
 *   `@ts-nocheck` need a description.
 * - `eslint-comments/require-description`: an `eslint-disable*` directive needs
 *   ` -- reason`.
 * - golangci `nolintlint` (`require-specific`): `//nolint` must name the
 *   linters it silences.
 */
import { walkASTNodes } from '../astWalk.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import { vocabularyOf } from '../vocabulary.js';

/** What kind of silencing a construct is. */
export type SilencedCheckKind = 'focused-test' | 'skipped-test' | 'inverted-test' | 'suppression';

/** One silencing construct in a file. */
export interface SilencedCheck {
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
  kind: SilencedCheckKind;
  /** The construct as written: `it.only`, `@ts-ignore`, `//nolint`. */
  construct: string;
  /** Why it is reported: the authority's requirement it misses. */
  missing: string;
}

/** What the silenced-check walk asks of a language. */
export interface SilenceSyntax {
  /** A comment that suppresses a check without what its authority requires, or null. */
  suppression(text: string): { construct: string; missing: string } | null;
  /** A call's callee as a focused, skipped or inverted test, or null; absent when the language has no such calls. */
  testFocusKind?(callee: string): 'focused-test' | 'skipped-test' | 'inverted-test' | null;
  /** Test skips the language writes as statements rather than callee names (Go's `t.Skip`). */
  statementSkips?(root: ASTNode, source: string, file: string, commentLines: ReadonlySet<number>): SilencedCheck[];
}


export { testFocusKind } from '../typescript/silenceSyntax.js';

/** Walk the tree depth-first. */
function walk(node: ASTNode, visit: (node: ASTNode) => void): void {
  walkASTNodes(node, (n) => { visit(n); });
}

/**
 * Every unexplained silencing construct in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param adapter - The file's language adapter.
 * @param file - The file's path; Go skips are read in `_test.go` files.
 * @returns The constructs, in source order.
 */
export function findSilencedChecks(root: ASTNode, source: string, adapter: LanguageAdapter, file = ''): SilencedCheck[] {
  const syntax = vocabularyOf(adapter, 'silence');
  const out: SilencedCheck[] = [];
  const commentLines = new Set<number>();
  const calls: ASTNode[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);

  walk(root, (node) => {
    if (adapter.isComment(node)) {
      const comment = text(node);
      for (let l = node.location.start.line; l <= node.location.end.line; l++) commentLines.add(l);
      const hit = syntax.suppression(comment);
      if (hit) out.push({ line: node.location.start.line, column: node.location.start.column + 1, kind: 'suppression', ...hit });
    } else if (syntax.testFocusKind && adapter.callTarget(node) !== null) {
      calls.push(node);
    }
  });

  if (syntax.statementSkips) out.push(...syntax.statementSkips(root, source, file, commentLines));
  for (const call of calls) {
    const callee = call.children?.[0];
    if (!callee) continue;
    const kind = syntax.testFocusKind?.(text(callee));
    if (!kind) continue;
    const line = call.location.start.line;
    // A skip with a comment on its line or the line above says why.
    if (kind !== 'focused-test' && (commentLines.has(line) || commentLines.has(line - 1))) continue;
    out.push({
      line,
      column: call.location.start.column + 1,
      kind,
      construct: text(callee).replace(/\s+/g, ''),
      missing: kind === 'focused-test'
        ? 'it runs only this test, so every other test in the file is silently skipped'
        : kind === 'inverted-test'
          ? 'it passes only while the code under test fails, with no comment saying why'
          : 'it disables the test with no comment saying why',
    });
  }
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
