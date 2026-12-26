/**
 * Where the values a Go database call binds come from: for each bound
 * argument (`$1`, `$2`, … in order), the lines of the earlier calls in the
 * same function whose `.Scan(&v)` is the only thing that ever assigns it.
 *
 * `missing-org-filter` reads this to tell a key lookup by an id the code just
 * read under a tenant filter (`SELECT id FROM t WHERE tenant_id=$1` scanned
 * into `id`, then `… WHERE id=$1`) from a lookup by an id a caller supplied.
 */
import type { GoSyntaxNode } from './goSyntax.js';
import { callArguments, enclosingFunction, unparen } from './goSyntax.js';
import { goSqlArgument } from './goSqlSafety.js';

/** `v` or `s.f`: the only shapes whose every write can be seen. */
const TRACEABLE = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/;

/**
 * The origins of each value a Go database call binds after its SQL argument.
 * @param call The database method's `call_expression`.
 * @returns Per bound argument, the 1-based lines of the earlier same-function
 *   calls whose `.Scan` is its only assignment, or null when anything else
 *   assigns it (a parameter, `:=`, `=`, a range, `&v` passed elsewhere) or no
 *   such scan precedes the call. Null overall when the call binds nothing or
 *   spreads a slice (`args...`).
 */
export function goBindArgOrigins(call: GoSyntaxNode): (number[] | null)[] | null {
  return goBindOrigins(call)?.origins ?? null;
}

/** The bind origins of a Go database call, with the called function's name
 *  for each origin that is a call result (`entry, err := r.base.CreateInTx(…)`
 *  → line ↦ `CreateInTx`) rather than a `.Scan`. */
export interface GoBindOrigins {
  readonly origins: (number[] | null)[];
  readonly calls: Record<number, string>;
  /** Each bound argument's source text (`tenant`, `entry.ID`). */
  readonly texts: string[];
}

/**
 * The origins of each value a Go database call binds, and which origins are
 * results of a call to another function.
 * @param call The database method's `call_expression`.
 * @returns See goBindArgOrigins; `calls` maps an origin line to the name of the function whose result is the value's only assignment. Null when the call binds nothing or spreads a slice.
 */
export function goBindOrigins(call: GoSyntaxNode): GoBindOrigins | null {
  const sql = goSqlArgument(call);
  const fn = enclosingFunction(call);
  if (!sql || !fn) return null;
  const args = callArguments(call);
  const at = args.findIndex((a) => a.startIndex === sql.startIndex);
  const bound = at < 0 ? [] : args.slice(at + 1);
  if (bound.length === 0 || /\.\.\.\s*\)\s*$/.test(call.childForFieldName('arguments')?.text ?? '')) return null;
  const line = call.startPosition.row + 1;
  const calls: Record<number, string> = {};
  const texts = bound.map((a) => unparen(a).text);
  return { origins: texts.map((t) => scannedOnlyFrom(t, fn, line, calls)), calls, texts };
}

/**
 * The names the function around a Go call binds as parameters or receiver.
 * @param call The database method's `call_expression`.
 * @returns The names, or null outside a function.
 */
export function goEnclosingParameters(call: GoSyntaxNode): string[] | null {
  const fn = enclosingFunction(call);
  return fn ? [...parameterNames(fn)] : null;
}

/** The lines of the calls whose `.Scan(&path)` is `path`'s only write in `fn`,
 *  or of the one call whose result is assigned to `path`'s root
 *  (`entry, err := f(…)`, recorded in `calls` with the callee's name), all
 *  before `line`; null otherwise. */
function scannedOnlyFrom(path: string, fn: GoSyntaxNode, line: number, calls: Record<number, string>): number[] | null {
  if (!TRACEABLE.test(path)) return null;
  const root = path.split('.')[0];
  if (parameterNames(fn).has(root)) return null;
  const origins = new Set<number>();
  let other = false;
  walk(fn.childForFieldName('body'), (n) => {
    if (other) return;
    if (n.type === 'unary_expression' && n.childForFieldName('operator')?.text === '&') {
      const operand = unparen(n.childForFieldName('operand') ?? n).text;
      if (operand !== path && operand !== root) return;
      const origin = scanOrigin(n);
      if (origin === null) other = true;
      else origins.add(origin);
    } else if (n.type === 'assignment_statement' || n.type === 'short_var_declaration') {
      const written = writtenNames(n.childForFieldName('left'));
      if (!written.some((t) => t === path || t === root)) return;
      if (path !== root && leavesFieldUnset(n, written.indexOf(root), path.slice(root.length + 1))) return;
      const result = written.indexOf(root) === 0 ? callResult(n) : null;
      if (result === null) other = true;
      else {
        origins.add(result.line);
        calls[result.line] = result.callee;
      }
    } else if (n.type === 'var_spec') {
      if (n.childForFieldName('value') && n.namedChildren.some((c) => c.type === 'identifier' && c.text === root)) other = true;
    } else if (n.type === 'range_clause') {
      if (writtenNames(n.childForFieldName('left')).some((t) => t === path || t === root)) other = true;
    }
  });
  if (other || origins.size === 0 || [...origins].some((o) => o >= line)) return null;
  return [...origins].sort((a, b) => a - b);
}

/** `made := Made{Name: name}` (or `&Made{…}`) seen from the path `made.ID`:
 *  the value assigned to the root at `index` is a composite literal that keys
 *  only other fields, so it leaves `field` at its zero value and is no write of it. */
function leavesFieldUnset(statement: GoSyntaxNode, index: number, field: string): boolean {
  const right = statement.childForFieldName('right');
  const values = right?.type === 'expression_list' ? right.namedChildren : right ? [right] : [];
  let value = index >= 0 ? values[index] : undefined;
  if (!value) return false;
  value = unparen(value);
  if (value.type === 'unary_expression' && value.childForFieldName('operator')?.text === '&') {
    value = unparen(value.childForFieldName('operand') ?? value);
  }
  if (value.type !== 'composite_literal') return false;
  const body = value.childForFieldName('body');
  for (const element of body?.namedChildren ?? []) {
    if (element.type !== 'keyed_element') return false; // positional: every field is set
    const key = element.namedChildren[0];
    if (key && unparen(key).text === field) return false;
  }
  return true;
}

/** `v, err := recv.F(…)` / `v := F(…)`: the line and name of the one call on
 *  the right, when the right side is exactly that call; else null. */
function callResult(statement: GoSyntaxNode): { line: number; callee: string } | null {
  const right = statement.childForFieldName('right');
  const values = right?.type === 'expression_list' ? right.namedChildren : right ? [right] : [];
  if (values.length !== 1) return null;
  const call = unparen(values[0]);
  if (call.type !== 'call_expression') return null;
  const callee = call.childForFieldName('function');
  const name = callee?.type === 'selector_expression' ? callee.childForFieldName('field')?.text
    : callee?.type === 'identifier' ? callee.text : undefined;
  return name ? { line: call.startPosition.row + 1, callee: name } : null;
}

/** The line of the query call `&v` is scanned from (`q(…).Scan(&v)`), or null
 *  when `&v` goes anywhere else. */
function scanOrigin(address: GoSyntaxNode): number | null {
  const list = address.parent;
  const call = list?.type === 'argument_list' ? list.parent : null;
  const callee = call?.type === 'call_expression' ? call.childForFieldName('function') : null;
  if (callee?.type !== 'selector_expression' || callee.childForFieldName('field')?.text !== 'Scan') return null;
  const query = unparen(callee.childForFieldName('operand') ?? callee);
  return query.type === 'call_expression' ? query.startPosition.row + 1 : null;
}

/** The names a function binds as parameters or its receiver. */
function parameterNames(fn: GoSyntaxNode): Set<string> {
  const names = new Set<string>();
  for (const field of ['receiver', 'parameters']) {
    for (const decl of fn.childForFieldName(field)?.namedChildren ?? []) {
      for (const c of decl.namedChildren) if (c.type === 'identifier') names.add(c.text);
    }
  }
  return names;
}

/** The texts of an assignment's left-hand expressions. */
function writtenNames(left: GoSyntaxNode | null): string[] {
  if (!left) return [];
  return left.type === 'expression_list' ? left.namedChildren.map((c) => unparen(c).text) : [unparen(left).text];
}

function walk(node: GoSyntaxNode | null, visit: (n: GoSyntaxNode) => void): void {
  if (!node) return;
  visit(node);
  for (const c of node.namedChildren) walk(c, visit);
}
