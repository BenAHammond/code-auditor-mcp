/**
 * Go code that checks an error and then returns nil in its place, as nilerr
 * (github.com/gostaticanalysis/nilerr, bundled in golangci-lint) defines it:
 * inside the block that runs when `err != nil`, a `return` whose error result
 * is the literal `nil`, while the block never uses `err` (no log, wrap,
 * `errors.Is`, `err.Error()`, send or store). The caller then sees success.
 *
 * Without type information the error is recognised syntactically: the
 * enclosing function's last result is `error`, and the checked name is bound
 * as the last name of a multi-value binding from a call (Go returns the error
 * last), a lone call binding under an error's conventional name, or a `var x
 * error` declaration. A reviewed
 * `//nolint:nilerr` or `//lint:ignore nilerr` on the line or the line above is
 * the author's verdict and is honoured.
 */
import type { ASTNode } from '../types.js';
import { goNolintCovers } from './goNolint.js';
import type { NilErrReturn } from '../../facts/errors.js';


const ERROR_NAME = /^err$|^err[A-Z]|Err$/;
const FUNCTIONS = new Set(['function_declaration', 'method_declaration', 'func_literal']);

/** The text of `n`. */
const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/** Whether a function node's last result type is `error`. */
function returnsError(fn: ASTNode, source: string): boolean {
  const kids = fn.children ?? [];
  const body = kids.findIndex((k) => k.type === 'block');
  const result = body > 0 ? kids[body - 1] : undefined;
  if (!result) return false;
  if (result.type === 'type_identifier') return textOf(source, result) === 'error';
  if (result.type !== 'parameter_list') return false;
  // The result list follows the parameter list; a bare parameter list before the
  // body is the parameters themselves when there is no result.
  const lists = kids.slice(0, body).filter((k) => k.type === 'parameter_list');
  const isResults = lists.length >= (fn.type === 'method_declaration' ? 3 : 2) && result === lists[lists.length - 1];
  if (!isResults) return false;
  const params = (result.children ?? []).filter((c) => c.type === 'parameter_declaration');
  const last = params[params.length - 1];
  const type = last?.children?.[last.children.length - 1];
  return !!type && textOf(source, type) === 'error';
}

/** Every node under `n`, not descending into nested function literals. */
function* within(n: ASTNode): Generator<ASTNode> {
  for (const c of n.children ?? []) {
    yield c;
    if (c.type !== 'func_literal') yield* within(c);
  }
}

/** Names the function binds from a call (`x, err := f()`, `err = g()`) or declares `error`. */
function errorNames(body: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  for (const n of within(body)) {
    if (n.type === 'short_var_declaration' || n.type === 'assignment_statement') {
      const kids = n.children ?? [];
      const left = kids[0];
      const right = kids.length > 1 ? kids[kids.length - 1] : undefined;
      if (!right || !(right.children ?? []).some((c) => c.type === 'call_expression')) continue;
      // Go returns the error last; a lone binding counts only under an error's
      // conventional name (Go Code Review Comments: `err`, `errFoo`/`fooErr`).
      const ids = (left?.children ?? []).filter((id) => id.type === 'identifier').map((id) => textOf(source, id));
      const last = ids[ids.length - 1];
      if (last && (ids.length > 1 || ERROR_NAME.test(last))) names.add(last);
    } else if (n.type === 'var_spec') {
      const kids = n.children ?? [];
      if (kids.some((k) => k.type === 'type_identifier' && textOf(source, k) === 'error')) {
        for (const id of kids) if (id.type === 'identifier') names.add(textOf(source, id));
      }
    }
  }
  return names;
}

/** The name `x` when `cond` is `x != nil`. */
function checkedName(cond: ASTNode | undefined, source: string): string | undefined {
  if (cond?.type !== 'binary_expression') return undefined;
  const [left, op, right] = cond.children ?? [];
  if (!left || !op || !right || textOf(source, op) !== '!=') return undefined;
  if (left.type === 'identifier' && right.type === 'nil') return textOf(source, left);
  if (right.type === 'identifier' && left.type === 'nil') return textOf(source, right);
  return undefined;
}

/** Whether `n` names `name` anywhere beneath it, nested closures included. */
function uses(n: ASTNode, name: string, source: string): boolean {
  if (n.type === 'identifier' && textOf(source, n) === name) return true;
  return (n.children ?? []).some((c) => uses(c, name, source));
}

/** A `return` directly in `block` whose last result is the literal `nil`. */
function nilReturns(block: ASTNode): ASTNode[] {
  const list = (block.children ?? []).find((c) => c.type === 'statement_list');
  return (list?.children ?? []).filter((s) => {
    if (s.type !== 'return_statement') return false;
    const values = s.children?.find((c) => c.type === 'expression_list');
    const last = values?.children?.filter((c) => c.type !== ',').pop();
    return last?.type === 'nil';
  });
}

/** Whether a reviewed suppression for nilerr covers `line`. */
function suppressed(lines: readonly string[], line: number): boolean {
  if (goNolintCovers(lines, line, 'nilerr')) return true;
  return [line, line - 1].some((l) => /\/\/lint:ignore\s+nilerr\b/.test(lines[l - 1] ?? ''));
}

/**
 * Every `return nil` that drops a checked error in one parsed Go file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The returns, in source order.
 */
export function findNilErrReturns(root: ASTNode, source: string): NilErrReturn[] {
  const lines = source.split('\n');
  const out: NilErrReturn[] = [];
  const visit = (__n: ASTNode): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [ASTNode][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [ASTNode];
      const __next: [ASTNode][] = [];
      const __queue = (q0: ASTNode): void => { __next.push([q0]); };
      ((): void => {
        if (FUNCTIONS.has(n.type)) checkFunction(n);
        for (const c of n.children ?? []) __queue(c);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  const checkFunction = (fn: ASTNode): void => {
    const body = fn.children?.find((c) => c.type === 'block');
    if (!body || !returnsError(fn, source)) return;
    const name = fn.type === 'func_literal' ? 'func literal' : textOf(source, fn.children?.find((c) => c.type === 'identifier' || c.type === 'field_identifier') ?? fn);
    const errs = errorNames(body, source);
    for (const n of within(body)) {
      if (n.type !== 'if_statement') continue;
      const kids = n.children ?? [];
      const at = kids.findIndex((k) => k.type === 'block');
      const err = checkedName(at > 0 ? kids[at - 1] : undefined, source);
      const init = kids.find((k) => k.type === 'short_var_declaration');
      const bound = err && (errs.has(err) || (init && errorNames({ ...n, children: [init] } as ASTNode, source).has(err)));
      if (!err || !bound || uses(kids[at], err, source)) continue;
      for (const ret of nilReturns(kids[at])) {
        const line = ret.location.start.line;
        if (!suppressed(lines, line)) out.push({ line, column: ret.location.start.column + 1, err, fn: name });
      }
    }
  };
  visit(root);
  return out.sort((a, b) => a.line - b.line);
}
