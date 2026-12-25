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
  readonly text: string;
  readonly namedChildren: readonly (RawNode | null)[];
  childForFieldName(name: string): RawNode | null;
}

/**
 * The type of each value a parameter list declares: each name in a declaration
 * counts (`a, b int` is two `int`s); an unnamed or variadic declaration counts once.
 * @param list - A `parameter_list` node.
 * @returns One normalized type text per value.
 */
function declaredTypes(list: RawNode): string[] {
  const types: string[] = [];
  for (const declaration of list.namedChildren) {
    if (!declaration || (declaration.type !== 'parameter_declaration' && declaration.type !== 'variadic_parameter_declaration')) continue;
    const names = declaration.namedChildren.filter((c) => c?.type === 'identifier').length;
    const type = declaration.childForFieldName('type');
    const text = normalizedType(type?.text ?? '', declaration.type === 'variadic_parameter_declaration');
    for (let i = type ? Math.max(1, names) : 1; i > 0; i--) types.push(text);
  }
  return types;
}

/** A type's text with package qualifiers and spaces removed; `...T` for a variadic. */
function normalizedType(text: string, variadic: boolean): string {
  const bare = text.replace(/\b[A-Za-z_]\w*\./g, '').replace(/\s+/g, '');
  return variadic ? `...${bare}` : bare;
}

/**
 * The parameter and result counts (and type texts) of a method declaration or method element.
 * @param node - A raw `method_declaration`, `function_declaration` or `method_elem` node.
 * @param generic - Whether a type parameter can appear in the signature (no type texts then).
 * @returns The counts, or null when the node has no parameter list.
 */
export function goArity(node: RawNode, generic = false): GoArity | null {
  const parameters = node.childForFieldName('parameters');
  if (!parameters) return null;
  const result = node.childForFieldName('result');
  const params = declaredTypes(parameters);
  const results = !result ? [] : result.type === 'parameter_list' ? declaredTypes(result) : [normalizedType(result.text, false)];
  return { parameters: params.length, results: results.length, ...(generic ? {} : { types: [...params, ...results] }) };
}
