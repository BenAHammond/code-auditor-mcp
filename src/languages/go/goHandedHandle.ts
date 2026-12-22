/**
 * Go: is an identifier a handle its enclosing function was handed by the
 * caller — one of the function's parameters (`func save(ctx context.Context,
 * tx *sql.Tx)`)? A method's receiver (`func (s *Store) …`) is not handed: it
 * is the object itself, and a handle held in its field is the object's own. A
 * closure that does not bind the name sees its outer function's binding.
 */
import type { GoSyntaxNode } from './goSqlSafety.js';

/** The names a `parameter_list` declares. */
function parameterNames(list: GoSyntaxNode | null): string[] {
  if (!list) return [];
  return list.namedChildren
    .filter((p) => p.type === 'parameter_declaration' || p.type === 'variadic_parameter_declaration')
    .flatMap((p) => p.namedChildren.filter((c) => c.type === 'identifier').map((c) => c.text));
}

/** Does `fn`'s body declare `name` itself (`name := …`, `var name …`)? */
function declaresLocally(fn: GoSyntaxNode, name: string): boolean {
  const body = fn.childForFieldName('body');
  if (!body) return false;
  const stack: GoSyntaxNode[] = [...body.namedChildren];
  for (let n = stack.pop(); n; n = stack.pop()) {
    if (n.type === 'func_literal') continue; // its own scope
    if (n.type === 'short_var_declaration') {
      const left = n.childForFieldName('left');
      if (left?.namedChildren.some((c) => c.type === 'identifier' && c.text === name)) return true;
    }
    if (n.type === 'var_spec' && n.namedChildren.some((c) => c.type === 'identifier' && c.text === name)) return true;
    stack.push(...n.namedChildren);
  }
  return false;
}

/**
 * Is `identifier` a handle its enclosing function was handed by its caller?
 *
 * @param identifier - The identifier at its use (a call chain's receiver root).
 * @returns True when the nearest function binding the name binds it as a parameter.
 */
export function goHandedHandle(identifier: GoSyntaxNode): boolean {
  if (identifier.type !== 'identifier') return false;
  const name = identifier.text;
  for (let cur = identifier.parent; cur; cur = cur.parent) {
    if (cur.type !== 'function_declaration' && cur.type !== 'method_declaration' && cur.type !== 'func_literal') continue;
    if (parameterNames(cur.childForFieldName('parameters')).includes(name)) return true;
    if (cur.type === 'method_declaration' && parameterNames(cur.childForFieldName('receiver')).includes(name)) return false;
    if (declaresLocally(cur, name)) return false;
  }
  return false;
}
