/**
 * The names a module exports, read from its syntax tree (declarations,
 * export lists, re-exports), with the default flag and the re-export source.
 */

import { getRawNode } from '../tree-sitter/rawNode.js';
import type { SyntaxNode } from '../tree-sitter/syntaxTree.js';
import { ANONYMOUS_DEFAULT } from '../../core/exportNames.js';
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
  // `export function f(): void;` (an overload or a .d.ts signature), `export namespace N {}`,
  // `export module M {}` and `export import A = B.C`.
  'function_signature',
  'internal_module',
  'module',
  'import_alias',
  // `export declare …`: the declaration inside.
  'ambient_declaration',
]);

/**
 * The names a declaration binds: every declarator of `const a = 1, b = 2`,
 * every binding of a destructuring pattern (`const { a, b: c, ...r } = o` →
 * a, c, r), the declaration inside `declare …`, else its own name.
 */
function declaredNames(decl: SyntaxNode): string[] {
  if (decl.type === 'ambient_declaration') {
    const inner = decl.namedChildren.find((c) => EXPORT_DECLARATION_TYPES.has(c.type));
    return inner ? declaredNames(inner) : [];
  }
  if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
    return decl.namedChildren
      .filter((c) => c.type === 'variable_declarator')
      .flatMap((d) => {
        const name = d.childForFieldName('name');
        return name ? bindingNames(name) : [];
      });
  }
  if (decl.type === 'import_alias') {
    const alias = decl.namedChildren[0];
    return alias?.type === 'identifier' ? [alias.text] : [];
  }
  const name = decl.childForFieldName('name');
  // `namespace A.B.C {}` exports A, its leftmost name; `declare module 'x' {}` names no binding.
  let root = name;
  while (root && root.type !== 'identifier' && root.type !== 'string' && root.namedChildren.length > 0) root = root.namedChildren[0];
  return root?.type === 'identifier' ? [root.text] : [];
}

/** The identifiers a binding pattern introduces (`{ a, b: c, d = 1, ...r }`, `[e, [f]]`). */
function bindingNames(pattern: SyntaxNode): string[] {
  switch (pattern.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      return [pattern.text];
    case 'pair_pattern': {
      const value = pattern.childForFieldName('value');
      return value ? bindingNames(value) : [];
    }
    case 'assignment_pattern':
    case 'object_assignment_pattern': {
      const left = pattern.childForFieldName('left');
      return left ? bindingNames(left) : [];
    }
    case 'object_pattern':
    case 'array_pattern':
    case 'rest_pattern':
      return pattern.namedChildren.flatMap(bindingNames);
    default:
      return [];
  }
}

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

/** The wrappers a default value is read through to the expression inside. */
const TRANSPARENT = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression']);

/** Function and class expressions, whose own name (if any) is their binding. */
const FUNCTION_LIKE = new Set(['function_expression', 'function', 'generator_function', 'arrow_function', 'class']);

/**
 * What `export default <value>` binds, for every consumer: an identifier's
 * name (an assignment's assigned value, `x = Button`), a named function or
 * class expression's name, `*default*` for an anonymous one. Any other
 * expression (a call, `new`, a member, a literal) binds nothing a consumer
 * can name: `name` is undefined, and a call may still record the bindings it
 * `wraps`, which only a renderer reads.
 */
function defaultBinding(value: SyntaxNode): { name?: string; wraps?: string[] } {
  if (TRANSPARENT.has(value.type)) return value.namedChildren[0] ? defaultBinding(value.namedChildren[0]) : {};
  if (value.type === 'identifier') return { name: value.text };
  // `export default x = Button` exports the assigned value.
  if (value.type === 'assignment_expression') {
    const right = value.childForFieldName('right');
    return right ? defaultBinding(right) : {};
  }
  if (FUNCTION_LIKE.has(value.type)) return { name: value.childForFieldName('name')?.text ?? ANONYMOUS_DEFAULT };
  if (value.type === 'call_expression') {
    const wraps = wrappedBindings(value);
    return wraps.length === 0 ? {} : { wraps };
  }
  return {};
}

const JSX = ['jsx_element', 'jsx_self_closing_element', 'jsx_fragment'];

/** Whether a function's body is or contains JSX (`() => <a />` included). */
function rendersJsx(fn: SyntaxNode): boolean {
  let body = fn.childForFieldName('body');
  while (body && TRANSPARENT.has(body.type)) body = body.namedChildren[0];
  return body != null && (JSX.includes(body.type) || body.descendantsOfType(JSX).length > 0);
}

/**
 * The bindings a wrapping call may wrap, nearest first: its own arguments,
 * then its callee call's (or the call a method is chained on) (`connect(map)(Panel)` → Panel, map;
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
    else if (FUNCTION_LIKE.has(arg.type)) {
      // An anonymous function is a candidate only when it renders (`withFallback(() => <a/>, Button)`),
      // never a style or config callback (`styled(Button)(p => ({ … }))`).
      const name = arg.childForFieldName('name')?.text;
      if (name !== undefined) out.push(name);
      else if (rendersJsx(arg)) out.push(ANONYMOUS_DEFAULT);
    }
    else if (arg.type === 'call_expression') out.push(...wrappedBindings(arg));
  }
  // The callee call (`styled(Button)\`…\``), or the call a method is chained on (`styled(Button).attrs({})\`…\``).
  let callee = call.childForFieldName('function');
  if (callee?.type === 'member_expression') callee = callee.childForFieldName('object');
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
  // Only the file's own statements: an `export` inside `declare module 'x' {}` or a namespace
  // exports from that module or namespace, not from this file.
  const stmts = adapter.findNodes(ast, { type: 'export_statement' }).filter((s) => getRawNode(s)?.parent?.type === 'program');
  const declared = new Set<string>();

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
    const raw = getRawNode(stmt);
    const decl = raw?.namedChildren.find((c) => EXPORT_DECLARATION_TYPES.has(c.type));
    if (decl) {
      const names = declaredNames(decl);
      // An overload's signatures and its implementation export one name.
      for (const name of names) {
        const key = `${isDefault}\0${name}`;
        if (declared.has(key)) continue;
        declared.add(key);
        out.push({ name, source, isDefault });
      }
      if (names.length === 0 && isDefault) out.push({ name: ANONYMOUS_DEFAULT, source, isDefault: true });
      continue;
    }

    // `export = x` is the module's default (what `import x from` reads under interop).
    if (raw?.children.some((c) => c.type === '=')) {
      const value = raw.namedChildren[0];
      out.push({ name: value?.type === 'identifier' ? value.text : ANONYMOUS_DEFAULT, source, isDefault: true });
      continue;
    }

    // `export default <expression>` (no declaration).
    if (isDefault) {
      const value = raw?.childForFieldName('value');
      // Every default is recorded, `*default*` when nothing names it: a default that exists is never
      // mistaken for one that was not seen.
      const binding = value ? defaultBinding(value) : {};
      if (binding.name !== undefined) out.push({ name: binding.name, source, isDefault: true });
      else if (value) out.push({ name: ANONYMOUS_DEFAULT, source, isDefault: true, ...(binding.wraps !== undefined ? { wraps: binding.wraps } : {}) });
    }

    // `export * from '…'`.
    const star = children.some((c) => adapter.getNodeText(c, sourceCode) === '*');
    if (star && source) out.push({ name: '*', source, isDefault: false });
  }

  return out;
}
