/**
 * The names a scope binds to values of its own (parameters and locals), read by
 * a language's binding table: for each node type that binds, the child nodes
 * holding the bound names. The walk is generic; which node types bind is the
 * language's to say, so each adapter passes its own table.
 */
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { ASTNode } from '../types.js';
import { getRawNode } from './rawNode.js';

/** A language's binding table: node type → the children naming what it binds. */
export type BindingLists = Readonly<Record<string, (n: TreeSitterNode) => Array<TreeSitterNode | null>>>;

/**
 * The plain identifiers `scope` binds, including those of closures inside it.
 * @param scope - The function (or other scope) node.
 * @param lists - The language's binding table.
 * @param identifierType - The language's node type for a plain identifier.
 * @returns The bound names.
 */
export function boundNames(scope: ASTNode, lists: BindingLists, identifierType: string): Set<string> {
  const names = new Set<string>();
  // Iterative: a deep expression chain must not overflow the stack.
  const stack: TreeSitterNode[] = [getRawNode(scope)];
  while (stack.length > 0) {
    const n = stack.pop() as TreeSitterNode;
    const list = lists[n.type];
    for (const target of list ? list(n) : []) {
      if (target?.type === identifierType) names.add(target.text);
    }
    const children = n.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) if (children[i]) stack.push(children[i] as TreeSitterNode);
  }
  return names;
}
