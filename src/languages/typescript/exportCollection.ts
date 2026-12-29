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

/**
 * The binding `export default <value>` exports: an identifier's name; through
 * a wrapping call, the wrapped value's (`memo(Button)`, `forwardRef(function
 * Button …)`, `connect(map)(Panel)`); a named function or class expression's
 * name; otherwise the anonymous default.
 */
function defaultBinding(value: SyntaxNode): string {
  if (value.type === 'identifier') return value.text;
  if (TRANSPARENT.has(value.type)) return value.namedChildren[0] ? defaultBinding(value.namedChildren[0]) : ANONYMOUS_DEFAULT;
  if (value.type === 'call_expression') {
    const args = value.childForFieldName('arguments');
    const first = args?.type === 'arguments' ? args.namedChildren[0] : undefined;
    return first ? defaultBinding(first) : ANONYMOUS_DEFAULT;
  }
  if (['function_expression', 'function', 'generator_function', 'class'].includes(value.type)) {
    return value.childForFieldName('name')?.text ?? ANONYMOUS_DEFAULT;
  }
  return ANONYMOUS_DEFAULT;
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
): Array<{ name: string; source?: string; isDefault: boolean; exported?: string }> {
  const out: Array<{ name: string; source?: string; isDefault: boolean; exported?: string }> = [];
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
      if (value) out.push({ name: defaultBinding(value), source, isDefault: true });
    }

    // `export * from '…'`.
    const star = children.some((c) => adapter.getNodeText(c, sourceCode) === '*');
    if (star && source) out.push({ name: '*', source, isDefault: false });
  }

  return out;
}
