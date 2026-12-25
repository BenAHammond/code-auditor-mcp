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
 * `export default …`, methods of `export class`). A declaration inside a
 * function body is local even when that function is exported, so the climb
 * stops at the first `statement_block` — otherwise every helper nested in an
 * exported component counted as an export.
 * @param node - The declaration node.
 * @returns Whether the node is part of the module's exports.
 */
export function isExported(node: ASTNode): boolean {
  if (hasModifier(node, 'export')) return true;
  let p = getRawNode(node)?.parent;
  while (p) {
    if (p.type === 'export_statement') return true;
    if (p.type === 'statement_block') return false;
    p = p.parent;
  }
  return false;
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
