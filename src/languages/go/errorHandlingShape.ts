/**
 * The Go error-handling shape of a parsed function body. Read through
 * readers/errorHandlingShape.ts, which parses the body.
 */
import { walkEach } from '../astWalk.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { withParsedSnippet } from '../tree-sitter/parseSnippet.js';

/**
 * The Go error-handling shape of a function body: what each `if err != nil { … }`
 * does with the error.
 *   - `propagate`   — returns it, unchanged (`return x, err`) or wrapped so
 *                     errors.Is/As still see it (`fmt.Errorf("…%w…", err)`,
 *                     `errors.Wrap/Wrapf/WithMessage(f)(err, …)`). Both are
 *                     idiomatic Go; neither is a deviation from the other.
 *   - `opaque-wrap` — returns a new error that formats it without `%w`
 *                     (`fmt.Errorf("…%v…", err)`), which breaks errors.Is/As
 *   - `panic`       — panics with it
 * Null when the body checks no error, or mixes shapes (same rule as TS).
 * @param root - The root of the body parsed as a Go function.
 * @returns `propagate`, `opaque-wrap` or `panic`; null when the body checks no error or mixes shapes.
 */
export function goErrorHandlingShape(root: TreeSitterNode): string | null {
  const shapes = new Set<string>();
  walkEach<TreeSitterNode>(root, (x) => x.namedChildren, (node) => {
    if (node.type === 'if_statement') {
      const errName = goCheckedErrorName(node.childForFieldName?.('condition') ?? null);
      const consequence = node.childForFieldName?.('consequence') ?? null;
      if (errName && consequence) {
        const shape = goErrorBlockShape(consequence, errName);
        if (shape) shapes.add(shape);
      }
    }
  });
  if (shapes.size !== 1) return null;
  return shapes.values().next().value ?? null;
}

/** `err != nil` (either side order) → `err`; anything else → null. */
function goCheckedErrorName(cond: TreeSitterNode | null): string | null {
  if (!cond || cond.type !== 'binary_expression') return null;
  if (cond.childForFieldName?.('operator')?.text !== '!=') return null;
  const left = cond.childForFieldName?.('left') ?? null;
  const right = cond.childForFieldName?.('right') ?? null;
  if (left?.type === 'identifier' && right?.type === 'nil') return left.text;
  if (right?.type === 'identifier' && left?.type === 'nil') return right.text;
  return null;
}

/** What an `if err != nil` block does with `err` (its first such statement). */
function goErrorBlockShape(block: TreeSitterNode, errName: string): string | null {
  // tree-sitter-go wraps a block's statements in a `statement_list`.
  const statements = block.namedChildren.flatMap((c) => (c.type === 'statement_list' ? c.namedChildren : [c]));
  for (const stmt of statements) {
    if (stmt.type === 'return_statement') {
      const values = stmt.namedChildren.flatMap((c) => (c.type === 'expression_list' ? c.namedChildren : [c]));
      if (values.some((v) => isGoWrapCall(v, errName))) return 'propagate';
      if (values.some((v) => v.type === 'identifier' && v.text === errName)) return 'propagate';
      if (values.some((v) => isGoOpaqueWrap(v, errName))) return 'opaque-wrap';
      continue;
    }
    if (stmt.type === 'expression_statement') {
      const call = stmt.namedChildren[0];
      if (call?.type === 'call_expression' && call.childForFieldName?.('function')?.text === 'panic') return 'panic';
    }
  }
  return null;
}

/** `fmt.Errorf("…%w…", err)` or `errors.Wrap|Wrapf|WithMessage|WithMessagef(err, …)`. */
function isGoWrapCall(node: TreeSitterNode, errName: string): boolean {
  if (node.type !== 'call_expression') return false;
  const callee = node.childForFieldName?.('function')?.text ?? '';
  const args = node.childForFieldName?.('arguments')?.namedChildren ?? [];
  if (callee === 'fmt.Errorf') {
    return args.some((a) => /%w/.test(a.text)) && args.some((a) => a.type === 'identifier' && a.text === errName);
  }
  if (/^errors\.(Wrap|Wrapf|WithMessage|WithMessagef)$/.test(callee)) {
    return args[0]?.type === 'identifier' && args[0].text === errName;
  }
  return false;
}

/** `fmt.Errorf("…%v…", err)` (or `err.Error()`): the error formatted into a new
 *  one without `%w`, so callers can no longer match it. */
function isGoOpaqueWrap(node: TreeSitterNode, errName: string): boolean {
  if (node.type !== 'call_expression' || node.childForFieldName?.('function')?.text !== 'fmt.Errorf') return false;
  const args = node.childForFieldName?.('arguments')?.namedChildren ?? [];
  const passesErr = args.some((a) => (a.type === 'identifier' && a.text === errName) || a.text === `${errName}.Error()`);
  return passesErr && !args.some((a) => /%w/.test(a.text));
}

/**
 * The error-handling shape of a stored function body: the body wrapped in a
 * function so it parses, then read by goErrorHandlingShape.
 *
 * @param body - The function's body text.
 * @returns The shape, or null when the body has no error handling or does not parse.
 */
export function goBodyErrorHandlingShape(body: string): string | null {
  return withParsedSnippet('go', `package p\nfunc __ca() ${body}`, goErrorHandlingShape);
}
