/**
 * The names a module exports, read from its syntax tree (declarations,
 * export lists, re-exports), with the default flag and the re-export source.
 */

import { getRawNode } from '../tree-sitter/rawNode.js';
import type { SyntaxNode } from '../tree-sitter/syntaxTree.js';
import { walkASTNodes } from '../astWalk.js';
import type { AST, LanguageAdapter, ASTNode } from '../types.js';
import { unquote } from '../../core/quotes.js';

/** Declaration node types an `export` statement may wrap. */
const EXPORT_DECLARATION_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'function_declaration',
  'generator_function_declaration',
  'lexical_declaration',
  'variable_declaration',
  'interface_declaration',
  'enum_declaration',
  'type_alias_declaration',
]);

/** Iterate an AST subtree (inclusive) for nodes matching a predicate. */
function collectNodes(root: ASTNode, pred: (n: ASTNode) => boolean): ASTNode[] {
  const out: ASTNode[] = [];
  walkASTNodes(root, (n) => {
    if (pred(n)) out.push(n);
  });
  return out;
}

/** The text of the first identifier/property_identifier descendant. */
function firstIdentifierText(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const id = collectNodes(node, (n) => n.type === 'identifier' || n.type === 'property_identifier')[0];
  return id ? adapter.getNodeText(id, sourceCode) : null;
}

/** The spec's name for a default export no binding names (`export default () => …`). */
export const ANONYMOUS_DEFAULT = '*default*';

/** The wrappers a default value is read through to the expression inside. */
const TRANSPARENT = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression']);

/** Function and class expressions, whose own name (if any) is their binding. */
const FUNCTION_LIKE = new Set(['function_expression', 'function', 'generator_function', 'arrow_function', 'class']);

/**
 * What `export default <value>` binds, for every consumer: an identifier's
 * name, a named function or class expression's name, `*default*` for an
 * anonymous one. Any other expression (a call, `new`, an assignment) binds
 * nothing a consumer can name: `name` is undefined, and a call may still
 * record the bindings it `wraps`, which only a renderer reads.
 */
function defaultBinding(value: SyntaxNode): { name?: string; wraps?: string[] } {
  if (TRANSPARENT.has(value.type)) return value.namedChildren[0] ? defaultBinding(value.namedChildren[0]) : {};
  if (value.type === 'identifier') return { name: value.text };
  if (FUNCTION_LIKE.has(value.type)) return { name: value.childForFieldName('name')?.text ?? ANONYMOUS_DEFAULT };
  if (value.type === 'call_expression') {
    const wraps = wrappedBindings(value);
    return wraps.length === 0 ? {} : { wraps };
  }
  return {};
}

/**
 * The bindings a wrapping call may wrap, nearest first: its own arguments,
 * then its callee call's (`connect(map)(Panel)` → Panel, map;
 * `styled(Button)(styles)` → styles, Button; `memo(() => …)` → `*default*`).
 * Which of them is the component, only a reader that knows the components
 * can say.
 */
function wrappedBindings(call: SyntaxNode): string[] {
  const out: string[] = [];
  const args = call.childForFieldName('arguments');
  for (let arg of args?.type === 'arguments' ? args.namedChildren : []) {
    while (arg && TRANSPARENT.has(arg.type)) arg = arg.namedChildren[0];
    if (!arg) continue;
    if (arg.type === 'identifier') out.push(arg.text);
    else if (FUNCTION_LIKE.has(arg.type)) out.push(arg.childForFieldName('name')?.text ?? ANONYMOUS_DEFAULT);
    else if (arg.type === 'call_expression') out.push(...wrappedBindings(arg));
  }
  const callee = call.childForFieldName('function');
  if (callee?.type === 'call_expression') out.push(...wrappedBindings(callee));
  return out;
}

/**
 * Collect a file's full export set — names, default flag, and re-export source.
 *
 * Differs from `adapter.extractExports` in two ways its readers rely on: it
 * also lists exported types (`interface`, `enum`, `type`), and it names a
 * clause specifier by its local binding (`export { a as b }` → `a`):
 *   1. `export const/class/function X` and `export default X` → name.
 *   2. `export { a, b }` / `export { a, b } from './x'` → each specifier name.
 *   3. `export * from './x'` → the special `*` name with its source.
 *
 * @param ast the parsed file AST
 * @param adapter the language adapter used to find `export_statement` nodes
 * @param sourceCode the file source text for reading node text
 * @returns every exported name with its re-export source and default flag
 */
export function collectExports(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): Array<{ name: string; source?: string; isDefault: boolean; exported?: string; wraps?: string[] }> {
  const out: Array<{ name: string; source?: string; isDefault: boolean; exported?: string; wraps?: string[] }> = [];
  const stmts = adapter.findNodes(ast, { type: 'export_statement' });

  for (const stmt of stmts) {
    const children = adapter.getChildren(stmt);
    const isDefault = children.some((c) => c.type === 'default' || adapter.getNodeText(c, sourceCode) === 'default');

    // Re-export source (string literal) — export { … } from '…' / export * from '…'.
    const sourceChild = children.find(
      (c) => c.type === 'string' || c.type === 'string_fragment' || c.type === 'template_string',
    );
    const source = sourceChild ? unquote(adapter.getNodeText(sourceChild, sourceCode)) : undefined;

    // Named export specifiers.
    const specifiers = collectNodes(stmt, (n) => n.type === 'export_specifier');
    for (const spec of specifiers) {
      const name = firstIdentifierText(spec, adapter, sourceCode);
      // `{ Button as LegacyButton }`: `name` stays the local binding; the
      // module's importers see `exported`.
      const alias = getRawNode(spec)?.childForFieldName?.('alias')?.text;
      const exported = alias === undefined ? undefined : unquote(alias);
      if (name) out.push({ name, source, isDefault: false, ...(exported !== undefined && exported !== name ? { exported } : {}) });
    }

    // A declaration wrapped by export.
    const decl = children.find((c) => EXPORT_DECLARATION_TYPES.has(c.type));
    if (decl) {
      const name = adapter.getNodeName(decl);
      if (name) out.push({ name, source, isDefault });
      else if (isDefault) out.push({ name: ANONYMOUS_DEFAULT, source, isDefault: true });
      continue;
    }

    // `export default <expression>` (no declaration).
    if (isDefault) {
      const value = getRawNode(stmt)?.childForFieldName?.('value');
      const binding = value ? defaultBinding(value) : {};
      if (binding.name !== undefined) out.push({ name: binding.name, source, isDefault: true });
      else if (binding.wraps !== undefined) out.push({ name: ANONYMOUS_DEFAULT, source, isDefault: true, wraps: binding.wraps });
    }

    // `export * from '…'`.
    const star = children.some((c) => adapter.getNodeText(c, sourceCode) === '*');
    if (star && source) out.push({ name: '*', source, isDefault: false });
  }

  return out;
}
