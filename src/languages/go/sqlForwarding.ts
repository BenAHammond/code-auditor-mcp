/**
 * How a Go function forwards its own parameter to the database as SQL
 * (`func run(db *sql.DB, q string) { db.Exec(q) }`), so its callers' SQL is
 * read where they call it (see SqlForwarding in ../vocabulary.ts).
 */
import { methodWrapperKey, type SqlForwarding } from '../vocabulary.js';
import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { goSqlArgument, type GoSyntaxNode } from './goSqlSafety.js';

/**
 * A Go function's parameter names in order: each name of a grouped
 * declaration (`a, b string`) takes its own position, an unnamed parameter
 * holds null, and a variadic one (`args ...any`) is last.
 *
 * @param fn The function node.
 * @returns One entry per parameter position.
 */
function goParameterNames(fn: ASTNode): (string | null)[] {
  const params = getRawNode(fn).childForFieldName('parameters');
  const names: (string | null)[] = [];
  for (const p of params?.namedChildren ?? []) {
    if (p.type !== 'parameter_declaration' && p.type !== 'variadic_parameter_declaration') continue;
    const ids = p.childrenForFieldName('name');
    if (ids.length === 0) names.push(null);
    for (const id of ids) names.push(id.text);
  }
  return names;
}

/**
 * The position among `params` that a method call sends as its SQL argument
 * (`db.Exec(q)` with `q` a parameter), or null.
 *
 * @param call The call node.
 * @param params The enclosing function's parameter names.
 * @returns The parameter position, or null.
 */
function goSinkParam(call: ASTNode, params: readonly (string | null)[]): number | null {
  const raw = getRawNode(call);
  if (raw.childForFieldName('function')?.type !== 'selector_expression') return null;
  const sql = goSqlArgument(raw);
  if (!sql || sql.type !== 'identifier') return null;
  const i = params.indexOf(sql.text);
  return i >= 0 ? i : null;
}

/** The named type a type expression denotes, through one pointer
 *  (`*Store` → `Store`, `Store[T]` → `Store`); null for anything else. */
function namedType(type: GoSyntaxNode | null): string | null {
  let t = type;
  if (t?.type === 'pointer_type') t = t.namedChildren[0] ?? null;
  if (t?.type === 'generic_type') t = t.childForFieldName('type');
  return t?.type === 'type_identifier' ? t.text : null;
}

/** A method's receiver type (`func (s *Store) run(…)` → `Store`); null for a function. */
function goReceiverType(fn: ASTNode): string | null {
  const raw = getRawNode(fn);
  if (raw.type !== 'method_declaration') return null;
  const decl = raw.childForFieldName('receiver')?.namedChildren.find((p) => p.type === 'parameter_declaration');
  return namedType(decl?.childForFieldName('type') ?? null);
}

/** The type the enclosing function declares `name` with, as its receiver or a
 *  parameter (`s *Store`); null when it declares no such name or the type is
 *  not a named type. */
function declaredType(from: GoSyntaxNode, name: string): string | null {
  let fn: GoSyntaxNode | null = from.parent;
  while (fn && fn.type !== 'method_declaration' && fn.type !== 'function_declaration' && fn.type !== 'func_literal') fn = fn.parent;
  if (!fn) return null;
  const lists = [fn.childForFieldName('receiver'), fn.childForFieldName('parameters')];
  for (const list of lists) {
    for (const p of list?.namedChildren ?? []) {
      if (p.type !== 'parameter_declaration') continue;
      if (p.childrenForFieldName('name').some((id) => id.text === name)) return namedType(p.childForFieldName('type'));
    }
  }
  return fn.type === 'func_literal' ? declaredType(fn, name) : null;
}

/** `x.m(…)` with `x` declared as the enclosing method's receiver or a parameter
 *  of a named type `T` → the key `T.m`; null otherwise. */
function goMemberCallKey(call: ASTNode): string | null {
  const raw = getRawNode(call);
  const callee = raw.childForFieldName('function');
  if (callee?.type !== 'selector_expression') return null;
  const operand = callee.childForFieldName('operand');
  const method = callee.childForFieldName('field')?.text;
  if (operand?.type !== 'identifier' || !method) return null;
  const type = declaredType(raw, operand.text);
  return type === null ? null : methodWrapperKey(type, method);
}

/** Go's SQL forwarding: a top-level function is reached by a bare call from
 *  any file of its package; a method through a receiver of its type, by the
 *  key {@link methodWrapperKey} names. */
export const GO_SQL_FORWARDING: SqlForwarding = {
  parameterNames: (fn) => goParameterNames(fn),
  bareCallable: (fn) => getRawNode(fn).type === 'function_declaration',
  sinkParam: (call, params) => goSinkParam(call, params),
  packageScoped: true,
  receiverType: goReceiverType,
  memberCallKey: goMemberCallKey,
};
