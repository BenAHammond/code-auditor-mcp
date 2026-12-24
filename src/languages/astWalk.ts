/**
 * Depth-first traversal of the language-neutral AST, without recursion. Every
 * tree walk in the language layer goes through here, so a deeply nested tree
 * (a 20,000-term concatenation is a 20,000-deep chain) cannot overflow the
 * stack and drop the file.
 */

import type { ASTNode } from './types.js';

/**
 * Visit `root` and every node under it, parents before children, children in
 * document order. A visitor that returns `false` skips that node's children.
 *
 * @param root - The node to start from.
 * @param visitor - Called once per node with its depth below `root`.
 */
export function walkASTNodes(root: ASTNode, visitor: (node: ASTNode, depth: number) => void | false): void {
  walkASTNodesWithState(root, 0, (node, depth) => (visitor(node, depth) === false ? false : depth + 1));
}

/**
 * {@link walkASTNodes}, carrying a value from each node to its children: the
 * visitor gets its parent's value and returns the value its children get, or
 * `false` to skip them.
 *
 * @param root - The node to start from.
 * @param initial - The value `root` is visited with.
 * @param visitor - Called once per node with the value its parent passed down.
 */
export function walkASTNodesWithState<S>(
  root: ASTNode,
  initial: S,
  visitor: (node: ASTNode, state: S) => S | false,
): void {
  const nodes: ASTNode[] = [root];
  const states: S[] = [initial];
  while (nodes.length > 0) {
    const node = nodes.pop() as ASTNode;
    const next = visitor(node, states.pop() as S);
    if (next === false) continue;
    const children = node.children;
    if (!children) continue;
    for (let i = children.length - 1; i >= 0; i--) {
      nodes.push(children[i]);
      states.push(next);
    }
  }
}
