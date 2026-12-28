/**
 * TypeScript / JavaScript declaration readings off the raw tree: an unnamed
 * modifier token (`export`, `default`, `type`, `?`, `...`), whether a
 * declaration is part of the module's exports, and a declaration's name.
 */

import { getRawNode } from '../tree-sitter/rawNode.js';
import type { ASTNode } from '../types.js';

/**
 * Check if an ASTNode has a specific keyword modifier.
 * In tree-sitter, modifiers appear as anonymous child nodes.
 * @param modifier
 * @param node
 * @returns
 */
export function hasModifier(node: ASTNode, modifier: string): boolean {
  const raw = getRawNode(node);
  if (!raw?.children) return false;

  for (const child of raw.children) {
    if (!child.isNamed && child.type === modifier) return true;
  }
  return false;
}

/**
 * Check if a node is exported: it carries an `export` modifier, or sits under
 * an `export_statement` (`export function f`, `export const f = () => …`,
 * `export default …`, methods of `export class`), or it is declared at module
 * level under a name its file's own export clause lists (`function f() {}` …
 * `export { f }`, `export { f as g }`, `export default f`). A declaration
 * inside a function body is local even when that function is exported, so the
 * climb stops at the first `statement_block` — otherwise every helper nested in
 * an exported component counted as an export.
 * @param node - The declaration node.
 * @returns Whether the node is part of the module's exports.
 */
export function isExported(node: ASTNode): boolean {
  if (hasModifier(node, 'export')) return true;
  const raw = getRawNode(node);
  let p = raw?.parent;
  while (p) {
    if (p.type === 'export_statement') return true;
    if (p.type === 'statement_block') return false;
    p = p.parent;
  }
  const name = raw ? moduleLevelName(raw) : undefined;
  return name !== undefined && clauseExports(raw as SyntaxNode).has(name);
}

type SyntaxNode = NonNullable<ReturnType<typeof getRawNode>>;

/**
 * The module-level name a declaration is exported under: its own (`function f`,
 * `class C`, `const f = …` by its declarator or the arrow it holds), or its
 * class's for a method (as `export class` exports its methods). Undefined below
 * module level.
 */
function moduleLevelName(node: SyntaxNode): string | undefined {
  const declarator = node.type === 'variable_declarator' ? node
    : node.parent?.type === 'variable_declarator' ? node.parent : undefined;
  if (declarator) return declarator.parent?.parent?.type === 'program' ? declarator.childForFieldName?.('name')?.text : undefined;
  let top = node;
  while (top.parent && top.parent.type !== 'program') top = top.parent;
  if (top.parent?.type !== 'program') return undefined;
  const isClass = top.type === 'class_declaration' || top.type === 'abstract_class_declaration';
  if (top === node || (isClass && node.type === 'method_definition')) return top.childForFieldName?.('name')?.text;
  return undefined;
}

/**
 * The names a declaration exported only through its file's clause is exported
 * under (`export { get_user as getUser }` → [getUser], `export default f` →
 * [default]); undefined when it carries its own `export` or is not in a clause.
 * @param node - The declaration node.
 * @returns The exported names, or undefined.
 */
export function clauseExportNames(node: ASTNode): string[] | undefined {
  // A method is exported with its class, under no name of its own.
  if (hasModifier(node, 'export') || node.type === 'method_definition') return undefined;
  const raw = getRawNode(node);
  for (let p = raw?.parent; p; p = p.parent) {
    if (p.type === 'export_statement') return undefined;
    if (p.type === 'statement_block') return undefined;
  }
  const name = raw ? moduleLevelName(raw) : undefined;
  return name === undefined ? undefined : clauseExports(raw as SyntaxNode).get(name);
}

/** Per syntax tree: each local name its export clauses list (no `from`) or
 *  `export default <name>` names, with the names it is exported under. */
const clauseExportCache = new WeakMap<object, Map<string, string[]>>();

function clauseExports(node: SyntaxNode): Map<string, string[]> {
  const tree = node.tree as object;
  const cached = clauseExportCache.get(tree);
  if (cached) return cached;
  const names = new Map<string, string[]>();
  const add = (local: string, exported: string): void => {
    const list = names.get(local);
    if (list) list.push(exported);
    else names.set(local, [exported]);
  };
  let root: SyntaxNode = node;
  while (root.parent) root = root.parent;
  for (const stmt of root.namedChildren) {
    if (stmt.type !== 'export_statement' || stmt.childForFieldName?.('source')) continue;
    // `export type { T }` exports a type, never a same-named value.
    if (stmt.children.some((c) => c.type === 'type')) continue;
    const clause = stmt.namedChildren.find((c) => c.type === 'export_clause');
    for (const spec of clause?.namedChildren ?? []) {
      if (spec.type !== 'export_specifier' || /^type\s/.test(spec.text)) continue;
      const local = spec.childForFieldName?.('name')?.text;
      // `export { a as "b-c" }`: the exported name is the string's text.
      const alias = spec.childForFieldName?.('alias');
      if (local) add(local, alias ? (alias.type === 'string' ? alias.text.slice(1, -1) : alias.text) : local);
    }
    const value = stmt.childForFieldName?.('value');
    if (value?.type === 'identifier') add(value.text, 'default');
  }
  clauseExportCache.set(tree, names);
  return names;
}

/**
 * Get the name of an ASTNode if it has one.
 * For tree-sitter, looks for a `name` property on the raw node,
 * or finds the first named child that looks like an identifier.
 * @param node
 * @returns
 */
export function getNodeName(node: ASTNode): string | null {
  const raw = getRawNode(node);
  if (!raw) return null;

  // Check for a direct name child
  for (const child of raw.namedChildren) {
    if (child.type === 'identifier' || child.type === 'property_identifier') {
      return child.text;
    }
  }

  // For variable_declarator nodes, the name is the first named child
  if (raw.type === 'variable_declarator') {
    const first = raw.namedChildren[0];
    if (first?.type === 'identifier') return first.text;
  }

  return null;
}
