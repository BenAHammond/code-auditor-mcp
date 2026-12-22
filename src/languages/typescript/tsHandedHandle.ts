/**
 * TypeScript/JavaScript: is an identifier a handle its enclosing function was
 * handed by the caller — a parameter (`(tx: Transaction) => …`), a name
 * destructured in the parameter list (`({ tx }: Args)`), or a name destructured
 * from a parameter in the body (`const { tx } = args`)? A closure that does not
 * bind the name sees its outer function's binding.
 */
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { isFunctionType } from '../tree-sitter/converter.js';

/**
 * The names a binding pattern introduces: the identifier itself, or every name
 * an object/array pattern destructures (default values and type annotations
 * aside).
 */
function patternNames(pattern: TreeSitterNode | null): string[] {
  if (!pattern) return [];
  switch (pattern.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      return [pattern.text];
    case 'object_pattern':
    case 'array_pattern':
      return pattern.namedChildren.flatMap((c) => patternNames(c));
    case 'pair_pattern':
      return patternNames(pattern.childForFieldName('value'));
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      return patternNames(pattern.childForFieldName('left'));
    case 'rest_pattern':
      return pattern.namedChildren.flatMap((c) => patternNames(c));
    default:
      return [];
  }
}

/** One name a parameter list binds, with the parameter's declared type when the name is the whole parameter. */
interface ParamBinding { name: string; typeText: string | null }

/** Every name a function's parameter list binds, destructured names included. */
function parameterBindings(fn: TreeSitterNode): ParamBinding[] {
  const params = fn.childForFieldName('parameters');
  if (!params) {
    // `x => …` — a single bare parameter.
    const single = fn.childForFieldName('parameter');
    return single ? patternNames(single).map((name) => ({ name, typeText: null })) : [];
  }
  return params.namedChildren.flatMap((p) => {
    if (p.type !== 'required_parameter' && p.type !== 'optional_parameter') {
      return patternNames(p).map((name) => ({ name, typeText: null }));
    }
    const pattern = p.childForFieldName('pattern');
    // `: T` — the annotation's text without its colon.
    const annotation = p.childForFieldName('type')?.text.replace(/^:\s*/, '') ?? null;
    const whole = pattern?.type === 'identifier';
    return patternNames(pattern).map((name) => ({ name, typeText: whole ? annotation : null }));
  });
}

/** The `const/let/var` declarators directly in a function body's statements. */
function bodyDeclarators(fn: TreeSitterNode): TreeSitterNode[] {
  const body = fn.childForFieldName('body');
  if (!body) return [];
  return body.namedChildren
    .filter((s) => s.type === 'lexical_declaration' || s.type === 'variable_declaration')
    .flatMap((s) => s.namedChildren.filter((d) => d.type === 'variable_declarator'));
}

/**
 * How `fn` binds `name`: from its parameters (directly, with the parameter's
 * declared type, or destructured from a parameter in its body), as some other
 * local, or not at all.
 */
function bindingIn(fn: TreeSitterNode, name: string): { typeText: string | null } | 'local' | 'none' {
  const params = parameterBindings(fn);
  const direct = params.find((p) => p.name === name);
  if (direct) return { typeText: direct.typeText };
  for (const d of bodyDeclarators(fn)) {
    if (!patternNames(d.childForFieldName('name')).includes(name)) continue;
    const value = d.childForFieldName('value');
    return value?.type === 'identifier' && params.some((p) => p.name === value.text) ? { typeText: null } : 'local';
  }
  return 'none';
}

/**
 * Is `identifier` a handle its enclosing function was handed by its caller?
 *
 * @param identifier - The identifier at its use (a call chain's receiver root).
 * @returns The handed binding's declared type text (null when it has none),
 *   or null when the nearest function binding the name does not bind it from its parameters.
 */
export function tsHandedHandle(identifier: TreeSitterNode): { typeText: string | null } | null {
  if (identifier.type !== 'identifier') return null;
  for (let cur = identifier.parent; cur; cur = cur.parent) {
    if (!isFunctionType(cur.type)) continue;
    const binding = bindingIn(cur, identifier.text);
    if (binding === 'local') return null;
    if (binding !== 'none') return binding;
  }
  return null;
}
