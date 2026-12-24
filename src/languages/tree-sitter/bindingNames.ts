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
  const visit = (n: TreeSitterNode): void => {
    const list = lists[n.type];
    for (const target of list ? list(n) : []) {
      if (target?.type === identifierType) names.add(target.text);
    }
    for (const child of n.namedChildren) if (child) visit(child);
  };
  visit(getRawNode(scope));
  return names;
}
