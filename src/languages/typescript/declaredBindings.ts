/**
 * TypeScript declared bindings: every name a file declares (variables and
 * destructured names, parameters, class fields, functions, classes, types),
 * each with its enclosing function scope and, for a value, a serializable
 * descriptor of its initializer. The adapter serves these through
 * `declaredBindings`; the shared binding environment adds the imports.
 */

import type { AST, ASTNode, LanguageAdapter, DeclaredBinding } from '../types.js';
import type { Binding, ValueDescriptor } from '../../facts/provenance.js';
import { constructedName, resolveReceiverRoot, deriveMemberPath } from '../provenance/receiverRoot.js';

/** Value node types that are literals: a binding initialised with one holds no handle. */
const NON_HANDLE_VALUE_TYPES = new Set([
  'string',
  'string_fragment',
  'template_string',
  'number',
  'object',
  'array',
  'true',
  'false',
  'null',
  'undefined',
  'regex',
  'bigint',
]);

/** Node types that declare a name in the file scope (value and/or type). */
const VALUE_DECLARATION_TYPES = new Set([
  'variable_declarator',
  'required_parameter',
  'optional_parameter',
  'public_field_definition',
  'function_declaration',
  'method_definition',
  'generator_function_declaration',
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
]);

const FUNCTION_NAME_TYPES = new Set([
  'function_declaration',
  'method_definition',
  'generator_function_declaration',
]);

const CLASS_NAME_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
]);

/** Node types that declare a *type-only* name (interface / type alias / enum) —
 *  a name that can appear in a type annotation but is not a runtime value, so a
 *  value reference to it is `unproven` and a same-named handle type is shadowed
 *  (Spec 70 criterion 9 — the type→package lookup must know the name is local). */
const TYPE_DECLARATION_TYPES = new Set([
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
]);

/** Node types that open a function scope (the nearest enclosing function a
 *  binding belongs to). Reused by `enclosingFunctionScope` below. */
const FUNCTION_SCOPE_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
]);

/** The binding's enclosing scope: the start byte offset (`range[0]`) of the
 *  enclosing function, or `0` for top-level. Two same-named bindings in
 *  different functions are distinct bindings, not a collision — the classifier
 *  keys on this when a reference's scope is known. A function/class/type
 *  declaration introduces its name into the *enclosing* scope, so the walk
 *  starts from its parent; a variable/parameter/field sits inside its scope
 *  directly. */
function enclosingFunctionScope(node: ASTNode, adapter: LanguageAdapter): number {
  let current: ASTNode | null =
    FUNCTION_NAME_TYPES.has(node.type) || CLASS_NAME_TYPES.has(node.type) || TYPE_DECLARATION_TYPES.has(node.type)
      ? adapter.getParent(node)
      : node;
  while (current) {
    if (FUNCTION_SCOPE_TYPES.has(current.type)) return current.range[0];
    current = adapter.getParent(current);
  }
  return 0;
}

/**
 * Every name the file declares, with its binding and enclosing scope, in
 * declaration order; no name collapse.
 *
 * @param ast - The parsed file.
 * @param adapter - The TypeScript adapter.
 * @param sourceCode - The file's source text.
 * @returns One entry per declared name.
 */
export function tsDeclaredBindings(ast: AST, adapter: LanguageAdapter, sourceCode: string): DeclaredBinding[] {
  const out: DeclaredBinding[] = [];
  const nodes = adapter.findNodes(ast, {
    custom: (n: ASTNode) => VALUE_DECLARATION_TYPES.has(n.type),
  });

  for (const node of nodes) {
    const scope = enclosingFunctionScope(node, adapter);

    if (node.type === 'variable_declarator') {
      for (const name of variableDeclaratorNames(node, adapter, sourceCode)) {
        if (name) out.push({ name, binding: { ...bindingFromDeclarator(node, adapter, sourceCode), scope } });
      }
      continue;
    }

    if (node.type === 'required_parameter' || node.type === 'optional_parameter') {
      const typeText = childTypeAnnotationText(node, adapter, sourceCode);
      const name = parameterName(node, adapter, sourceCode);
      if (name) {
        out.push({ name, binding: { kind: 'parameter', typeText, scope } });
        continue;
      }
      const pattern = adapter.getChildren(node).find((c) => c.type === 'object_pattern');
      if (pattern && typeText) {
        for (const { name: member, path } of objectPatternMembers(pattern, adapter, sourceCode, [])) {
          out.push({ name: member, binding: { kind: 'parameter', typeText, typePath: path, scope } });
        }
      }
      continue;
    }

    if (node.type === 'public_field_definition') {
      const name = fieldName(node, adapter, sourceCode);
      if (name) out.push({ name, binding: { ...bindingFromField(node, adapter, sourceCode), scope } });
      continue;
    }

    if (FUNCTION_NAME_TYPES.has(node.type)) {
      const name = adapter.getNodeName(node);
      if (name) {
        const returnTypeText = childTypeAnnotationText(node, adapter, sourceCode);
        out.push({ name, binding: { kind: 'function', ...(returnTypeText ? { returnTypeText } : {}), scope } });
      }
      continue;
    }

    if (CLASS_NAME_TYPES.has(node.type)) {
      const name = adapter.getNodeName(node);
      if (name) out.push({ name, binding: { kind: 'class', scope } });
      continue;
    }

    if (TYPE_DECLARATION_TYPES.has(node.type)) {
      const name = adapter.getNodeName(node);
      if (name) out.push({ name, binding: { kind: 'type', scope } });
    }
  }

  return out;
}

function variableDeclaratorNames(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string[] {
  const children = adapter.getChildren(node);
  const nameNode = children.find(
    (c) => c.type === 'identifier' || c.type === 'object_pattern' || c.type === 'array_pattern',
  );
  if (!nameNode) return [];
  if (nameNode.type === 'identifier') return [adapter.getNodeText(nameNode, sourceCode) ?? ''];
  const names: string[] = [];
  collectPatternNames(nameNode, adapter, sourceCode, names);
  return names;
}

function collectPatternNames(node: ASTNode, adapter: LanguageAdapter, sourceCode: string, out: string[]): void {
  if (node.type === 'identifier') {
    const name = adapter.getNodeText(node, sourceCode);
    if (name) out.push(name);
    return;
  }
  for (const child of adapter.getChildren(node)) {
    if ([':', '=', '{', '}', '[', ']', ','].includes(child.type)) continue;
    collectPatternNames(child, adapter, sourceCode, out);
  }
}

/**
 * The names an object pattern binds, each with the member path it reads
 * (`{ form, db: { pool: p } }` → `form` at `['form']`, `p` at `['db', 'pool']`).
 * A rest element (`...rest`) holds no single member and is skipped.
 */
function objectPatternMembers(
  pattern: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  prefix: readonly string[],
): { name: string; path: string[] }[] {
  const out: { name: string; path: string[] }[] = [];
  for (const child of adapter.getChildren(pattern)) {
    if (child.type === 'shorthand_property_identifier_pattern') {
      const name = adapter.getNodeText(child, sourceCode);
      if (name) out.push({ name, path: [...prefix, name] });
    } else if (child.type === 'object_assignment_pattern') {
      const left = adapter.getChildren(child)[0];
      const name = left ? adapter.getNodeText(left, sourceCode) : null;
      if (left?.type === 'shorthand_property_identifier_pattern' && name) out.push({ name, path: [...prefix, name] });
    } else if (child.type === 'pair_pattern') {
      const [key, , value] = adapter.getChildren(child).filter((c) => c.type !== 'comment');
      const keyText = key && (key.type === 'property_identifier' || key.type === 'shorthand_property_identifier') ? adapter.getNodeText(key, sourceCode) : null;
      if (!keyText || !value) continue;
      const target = value.type === 'assignment_pattern' ? adapter.getChildren(value)[0] : value;
      if (target?.type === 'identifier') {
        const name = adapter.getNodeText(target, sourceCode);
        if (name) out.push({ name, path: [...prefix, keyText] });
      } else if (target?.type === 'object_pattern') {
        out.push(...objectPatternMembers(target, adapter, sourceCode, [...prefix, keyText]));
      }
    }
  }
  return out;
}

function parameterName(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const id = adapter.getChildren(node).find((c) => c.type === 'identifier');
  return id ? adapter.getNodeText(id, sourceCode) : null;
}

function fieldName(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const id = adapter.getChildren(node).find(
    (c) => c.type === 'property_identifier' || c.type === 'field_identifier',
  );
  return id ? adapter.getNodeText(id, sourceCode) : null;
}

function childTypeAnnotationText(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | undefined {
  const typeNode = adapter.getChildren(node).find((c) => c.type === 'type_annotation');
  if (!typeNode) return undefined;
  return adapter.getNodeText(typeNode, sourceCode).trim();
}

function bindingFromDeclarator(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): Binding {
  const children = adapter.getChildren(node);
  const typeNode = children.find((c) => c.type === 'type_annotation');
  let valueNode: ASTNode | undefined;
  let pastEquals = false;
  for (const child of children) {
    if (child.type === '=' || child.type === 'equals') { pastEquals = true; continue; }
    if (child.type === ':' || child.type === 'type_annotation') continue;
    if (pastEquals || (!valueNode && child.type !== 'identifier' && child.type !== 'object_pattern' && child.type !== 'array_pattern')) {
      valueNode = child;
      break;
    }
  }
  return {
    kind: 'variable',
    typeText: typeNode ? adapter.getNodeText(typeNode, sourceCode).trim() : undefined,
    value: valueNode ? describeValue(valueNode, adapter, sourceCode) : undefined,
  };
}

function bindingFromField(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): Binding {
  const children = adapter.getChildren(node);
  const typeNode = children.find((c) => c.type === 'type_annotation');
  const valueNode = children.find(
    (c) =>
      c.type !== 'property_identifier' &&
      c.type !== 'field_identifier' &&
      c.type !== 'decorator' &&
      c.type !== 'accessibility_modifier' &&
      c.type !== 'private' &&
      c.type !== 'public' &&
      c.type !== 'protected' &&
      c.type !== 'static' &&
      c.type !== 'readonly' &&
      c.type !== 'abstract' &&
      c.type !== 'type_annotation',
  );
  return {
    kind: 'field',
    typeText: typeNode ? adapter.getNodeText(typeNode, sourceCode).trim() : undefined,
    value: valueNode ? describeValue(valueNode, adapter, sourceCode) : undefined,
  };
}

/**
 * Extract a serializable {@link ValueDescriptor} from a value/initializer
 * expression node, mirroring {@link classifyValue}'s structural dispatch exactly
 * but extracting names/structure instead of classifying. The descriptor lets a
 * binding outlive its file's AST; classification is deferred to
 * {@link classifyValue} at the point of use, where the file's provenance and
 * bindings are known.
 */
function describeValue(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): ValueDescriptor {
  const { type } = node;
  if (NON_HANDLE_VALUE_TYPES.has(type)) return { kind: 'literal' };
  if (type === 'identifier') return { kind: 'identifier', name: adapter.getNodeText(node, sourceCode) ?? '' };

  if (type === 'await_expression' || type === 'parenthesized_expression' || type === 'binary_expression' || type === 'ternary_expression') {
    for (const child of adapter.getChildren(node)) {
      if (type === 'await_expression' && child.type === 'await') continue;
      if (type === 'parenthesized_expression' && (child.type === '(' || child.type === ')')) continue;
      if ((type === 'binary_expression' || type === 'ternary_expression') && isPunctuation(child.type)) continue;
      return { kind: 'unwrap', operand: describeValue(child, adapter, sourceCode) };
    }
    return { kind: 'unwrap', operand: null };
  }

  if (adapter.constructedType(node)) {
    return { kind: 'new', ctorName: constructedName(node, adapter, sourceCode) };
  }

  const target = adapter.callTarget(node);
  if (target) {
    const callee = target.callee;
    if (callee?.type === 'identifier') {
      return { kind: 'call', calleeKind: 'identifier', calleeName: adapter.getNodeText(callee, sourceCode) ?? '', receiverRoot: null };
    }
    if (callee && adapter.memberAccess(callee)) {
      return { kind: 'call', calleeKind: 'member', calleeName: null, receiverRoot: resolveReceiverRoot(callee, adapter, sourceCode) };
    }
    return { kind: 'call', calleeKind: 'other', calleeName: null, receiverRoot: null };
  }

  if (adapter.memberAccess(node)) {
    const root = resolveReceiverRoot(node, adapter, sourceCode);
    const path = root ? deriveMemberPath(root, adapter.getNodeText(node, sourceCode) ?? '', false) : [];
    return path.length > 0 ? { kind: 'member', root, path } : { kind: 'member', root };
  }

  if (type === 'as_expression' || type === 'satisfies_expression') {
    const children = adapter.getChildren(node);
    const typeNode = children.find((c) => c.type === 'type_annotation' || c.type === 'predefined_type');
    if (typeNode) {
      return { kind: 'as', typeText: adapter.getNodeText(typeNode, sourceCode), operand: null };
    }
    const operand = children.find((c) => c.type !== 'as' && c.type !== 'satisfies');
    if (operand && operand !== node) return { kind: 'as', typeText: null, operand: describeValue(operand, adapter, sourceCode) };
    return { kind: 'as', typeText: null, operand: null };
  }

  if (type === 'arrow_function' || type === 'function_expression' || type === 'function') {
    return { kind: 'function' };
  }

  return { kind: 'other' };
}

/**
 * Whether a node type is an operator or punctuation token.
 * @param type - The node type.
 * @returns True for an operator or punctuation token.
 */
function isPunctuation(type: string): boolean {
  return [
    '?', ':', '(', ')', '??', '&&', '||', '=', '===', '==', '+', '-', '*', '/', '%', '.', ',',
  ].includes(type);
}
