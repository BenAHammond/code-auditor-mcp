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
import type { ASTNode } from '../languages/types.js';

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

/** ban-ts-comment's default `minimumDescriptionLength`. */
const MIN_DESCRIPTION = 3;

const TS_DIRECTIVE = /@(ts-ignore|ts-expect-error|ts-nocheck)\b(.*)$/s;
const ESLINT_DIRECTIVE = /^\s*(eslint-disable(?:-next-line|-line)?)\b(.*)$/s;
const NOLINT_DIRECTIVE = /^\/\/\s*nolint(?::([\w,-]+))?(?=\s|$)/;

/** The text of a comment with its delimiters removed. */
function commentBody(text: string): string {
  if (text.startsWith('//')) return text.slice(2);
  if (text.startsWith('/*')) return text.slice(2, text.endsWith('*/') ? -2 : undefined).replace(/^\s*\*/gm, '');
  return text;
}

/** A description after a directive, with a leading `--` or `:` separator stripped. */
function description(rest: string): string {
  return rest.trim().replace(/^(--|:)\s*/, '').trim();
}

/**
 * Classify one comment as a suppression that lacks what its authority
 * requires, or null when it is not a suppression or carries a reason.
 * @param text - The comment's source text, delimiters included.
 * @param language - The file's language (`go` reads `//nolint`).
 * @returns The construct and what it misses, or null.
 */
export function unexplainedSuppression(text: string, language: string): { construct: string; missing: string } | null {
  if (language === 'go') {
    const m = NOLINT_DIRECTIVE.exec(text);
    if (!m) return null;
    return m[1] === undefined
      ? { construct: '//nolint', missing: 'it names no linter, so it silences every check on the line' }
      : null;
  }
  const body = commentBody(text);
  const ts = TS_DIRECTIVE.exec(body);
  if (ts) {
    return description(ts[2]).length >= MIN_DESCRIPTION
      ? null
      : { construct: `@${ts[1]}`, missing: 'it gives no description of why the type error is expected' };
  }
  const es = ESLINT_DIRECTIVE.exec(body);
  if (es) {
    // require-description: the reason follows ` -- `.
    const reason = es[2].includes('--') ? es[2].slice(es[2].indexOf('--') + 2).trim() : '';
    return reason.length > 0 ? null : { construct: es[1], missing: 'it gives no `-- reason` for disabling the rule' };
  }
  return null;
}

const TEST_FUNCTIONS = new Set(['describe', 'it', 'test', 'context', 'suite']);
const FOCUS_ALIASES = new Set(['fit', 'fdescribe', 'ftest']);
const SKIP_ALIASES = new Set(['xit', 'xdescribe', 'xtest', 'xcontext']);

/**
 * Classify a call's callee text as a focused or skipped test.
 * @param callee - The callee as written (`it.only`, `xit`, `describe.skip.each`).
 * @returns The kind, or null for any other call.
 */
export function testFocusKind(callee: string): 'focused-test' | 'skipped-test' | 'inverted-test' | null {
  const parts = callee.replace(/\s+/g, '').split('.');
  if (parts.length === 1) {
    if (FOCUS_ALIASES.has(parts[0])) return 'focused-test';
    if (SKIP_ALIASES.has(parts[0])) return 'skipped-test';
    return null;
  }
  if (!TEST_FUNCTIONS.has(parts[0])) return null;
  if (parts[1] === 'only') return 'focused-test';
  if (parts[1] === 'skip') return 'skipped-test';
  // Vitest `test.fails`: the test passes only while its assertion fails.
  if (parts[1] === 'fails') return 'inverted-test';
  return null;
}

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
  const visit = (node: ASTNode, conditional: boolean): void => {
    if (node.type === 'call_expression' && !conditional) {
      const callee = node.children?.[0];
      const method = callee?.type === 'selector_expression' ? callee.children?.[callee.children.length - 1] : undefined;
      const line = node.location.start.line;
      if (callee && method && GO_SKIPS.has(text(method)) && !commentLines.has(line) && !commentLines.has(line - 1)) {
        out.push({ line, column: node.location.start.column + 1, kind: 'skipped-test', construct: text(callee), missing: 'it skips the test unconditionally with no comment saying why' });
      }
    }
    for (const child of node.children ?? []) visit(child, conditional || node.type === 'if_statement');
  };
  visit(root, false);
  return out;
}

/** Walk the tree depth-first. */
function walk(node: ASTNode, visit: (node: ASTNode) => void): void {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

/**
 * Every unexplained silencing construct in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @param file - The file's path; Go skips are read in `_test.go` files.
 * @returns The constructs, in source order.
 */
export function findSilencedChecks(root: ASTNode, source: string, language: string, file = ''): SilencedCheck[] {
  const out: SilencedCheck[] = [];
  const commentLines = new Set<number>();
  const calls: ASTNode[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);

  walk(root, (node) => {
    if (node.type === 'comment') {
      const comment = text(node);
      for (let l = node.location.start.line; l <= node.location.end.line; l++) commentLines.add(l);
      const hit = unexplainedSuppression(comment, language);
      if (hit) out.push({ line: node.location.start.line, column: node.location.start.column + 1, kind: 'suppression', ...hit });
    } else if (node.type === 'call_expression' && language !== 'go') {
      calls.push(node);
    }
  });

  if (language === 'go' && file.endsWith('_test.go')) out.push(...goSkips(root, source, commentLines));
  for (const call of calls) {
    const callee = call.children?.[0];
    if (!callee) continue;
    const kind = testFocusKind(text(callee));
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
