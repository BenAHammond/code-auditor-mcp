/**
 * Go package scope for the SQL value reader: a Go package is one namespace
 * across its files, so a name a file declares nowhere names a package-level
 * declaration in a sibling file, and a sibling's literal string constants are
 * as static as the file's own.
 */
import type { GoSyntaxNode } from './goSqlSafety.js';

/** Node types whose `name` field declares names in the enclosing scope. */
const NAMED_DECLARATIONS = new Set([
  'const_spec', 'var_spec', 'parameter_declaration', 'variadic_parameter_declaration',
  'function_declaration', 'method_declaration', 'type_spec', 'type_alias', 'import_spec',
  'type_parameter_declaration', 'field_declaration',
]);

/** Node types whose `left` side declares names (`x := …`, `for k, v := range …`). */
const LEFT_DECLARATIONS = new Set(['short_var_declaration', 'range_clause', 'receive_statement']);

const declaredByTree = new WeakMap<object, Set<string>>();

/** Every name the file declares, anywhere. */
function declaredNames(root: GoSyntaxNode): Set<string> {
  const key = root.tree ?? root;
  const cached = declaredByTree.get(key);
  if (cached) return cached;
  const names = new Set<string>();
  const stack: GoSyntaxNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop() as GoSyntaxNode;
    if (NAMED_DECLARATIONS.has(n.type)) for (const id of n.childrenForFieldName('name')) names.add(id.text);
    if (LEFT_DECLARATIONS.has(n.type) && (n.type !== 'range_clause' || n.text.includes(':='))) {
      const left = n.childForFieldName('left');
      for (const id of left?.type === 'expression_list' ? left.namedChildren : left ? [left] : []) if (id.type === 'identifier') names.add(id.text);
    }
    if (n.type === 'labeled_statement') { const label = n.childForFieldName('label'); if (label) names.add(label.text); }
    for (const c of n.namedChildren) stack.push(c);
  }
  declaredByTree.set(key, names);
  return names;
}

/** The root of the tree a node is in. */
function rootOf(node: GoSyntaxNode): GoSyntaxNode {
  let n = node;
  while (n.parent) n = n.parent;
  return n;
}

/** An identifier use its file declares nowhere → its name; else null. */
export function goPackageScopeName(use: GoSyntaxNode): string | null {
  if (use.type !== 'identifier') return null;
  return declaredNames(rootOf(use)).has(use.text) ? null : use.text;
}

/** A Go string literal's value: a raw literal's text, an interpreted one's
 *  decoded escapes; null for an escape JSON does not read. */
function stringValue(lit: GoSyntaxNode): string | null {
  if (lit.type === 'raw_string_literal') return lit.text.slice(1, -1);
  if (lit.type !== 'interpreted_string_literal') return null;
  try {
    return JSON.parse(lit.text) as string;
  } catch {
    return null;
  }
}

/**
 * Every top-level `const`/`var` whose value is one string literal, by name.
 *
 * @param root - The file's root node.
 * @returns Name → the literal's value; a spec whose value is not one string
 *   literal (a call, a concatenation, an escape JSON cannot read) is left out.
 */
export function goPackageConstants(root: GoSyntaxNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (const decl of root.namedChildren) {
    if (decl.type !== 'const_declaration' && decl.type !== 'var_declaration') continue;
    const specs = decl.namedChildren.flatMap((c) => (c.type === 'var_spec_list' ? c.namedChildren : [c]));
    for (const spec of specs) {
      if (spec.type !== 'const_spec' && spec.type !== 'var_spec') continue;
      const names = spec.childrenForFieldName('name');
      const valueList = spec.childForFieldName('value');
      const values = valueList?.type === 'expression_list' ? valueList.namedChildren : valueList ? [valueList] : [];
      if (names.length !== values.length) continue;
      names.forEach((name, i) => {
        const value = stringValue(values[i]);
        if (value !== null) out[name.text] = value;
      });
    }
  }
  return out;
}
