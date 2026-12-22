/**
 * A Go signature's parameter and result counts, read from a method
 * declaration or an interface's method element. Go requires an implementing
 * method's signature to be identical to the interface's, so different counts
 * prove a type does not implement it.
 */
import type { GoArity } from '../../facts/functionIndex.js';

/** The tree-sitter node shape this reads (a raw node). */
interface RawNode {
  readonly type: string;
  readonly namedChildren: readonly (RawNode | null)[];
  childForFieldName(name: string): RawNode | null;
}

/**
 * How many values a parameter list declares: each name in a declaration
 * counts (`a, b int` is 2); an unnamed or variadic declaration counts once.
 * @param list - A `parameter_list` node.
 * @returns The count.
 */
function declaredCount(list: RawNode): number {
  let count = 0;
  for (const declaration of list.namedChildren) {
    if (!declaration || (declaration.type !== 'parameter_declaration' && declaration.type !== 'variadic_parameter_declaration')) continue;
    const names = declaration.namedChildren.filter((c) => c?.type === 'identifier').length;
    const hasType = declaration.childForFieldName('type') !== null;
    count += hasType ? Math.max(1, names) : 1;
  }
  return count;
}

/**
 * The parameter and result counts of a method declaration or method element.
 * @param node - A raw `method_declaration`, `function_declaration` or `method_elem` node.
 * @returns The counts, or null when the node has no parameter list.
 */
export function goArity(node: RawNode): GoArity | null {
  const parameters = node.childForFieldName('parameters');
  if (!parameters) return null;
  const result = node.childForFieldName('result');
  const results = !result ? 0 : result.type === 'parameter_list' ? declaredCount(result) : 1;
  return { parameters: declaredCount(parameters), results };
}
