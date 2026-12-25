/**
 * The one `NodePattern` matcher behind every tree-sitter adapter's
 * `findNodes`: type, name, child, parent and custom-predicate clauses.
 */
import type { ASTNode, NodePattern } from './types.js';

/**
 * True when `node` satisfies every clause of `pattern`.
 * @param node - The node to test.
 * @param pattern - The pattern; absent clauses match anything.
 * @param nameOf - The adapter's name for a node, or null when it has none.
 * @returns Whether the node matches.
 */
export function matchesNodePattern(
  node: ASTNode,
  pattern: NodePattern,
  nameOf: (node: ASTNode) => string | null,
): boolean {
  if (pattern.type !== undefined) {
    const types = Array.isArray(pattern.type) ? pattern.type : [pattern.type];
    // An ASTNode's type is its grammar node type, copied at conversion: no
    // round trip to the parser per node tested.
    if (!types.includes(node.type)) return false;
  }

  if (pattern.name !== undefined) {
    const nodeName = nameOf(node);
    if (nodeName === null) return false;
    if (typeof pattern.name === 'string') {
      if (nodeName !== pattern.name) return false;
    } else if (pattern.name instanceof RegExp) {
      if (!pattern.name.test(nodeName)) return false;
    }
  }

  if (pattern.hasChild !== undefined) {
    const childNodes = node.children ?? [];
    if (!childNodes.some((c) => matchesNodePattern(c, pattern.hasChild!, nameOf))) return false;
  }

  if (pattern.hasParent !== undefined) {
    if (!node.parent) return false;
    if (!matchesNodePattern(node.parent, pattern.hasParent, nameOf)) return false;
  }

  if (pattern.custom !== undefined) {
    if (!pattern.custom(node)) return false;
  }

  return true;
}
