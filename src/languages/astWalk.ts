/**
 * Depth-first traversal of the language-neutral AST, without recursion. Every
 * tree walk in the language layer goes through here, so a deeply nested tree
 * (a 20,000-term concatenation is a 20,000-deep chain) cannot overflow the
 * stack and drop the file.
 */

import type { ASTNode } from './types.js';
import { walkListed } from './nodeIndex.js';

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
  walkListed(root, initial, visitor);
}

/**
 * The traversal under every walker here, for any tree: `children` names a
 * node's children (a raw tree-sitter walk passes `n => n.namedChildren`).
 * Parents before children, children in document order; the visitor gets its
 * parent's value and returns its children's, or `false` to skip them.
 *
 * @param root - The node to start from.
 * @param children - A node's children (null entries are skipped).
 * @param initial - The value `root` is visited with.
 * @param visitor - Called once per node with the value its parent passed down.
 */
export function walkTree<N, S>(
  root: N,
  children: (node: N) => readonly (N | null)[] | undefined,
  initial: S,
  visitor: (node: N, state: S) => S | false,
): void {
  const nodes: N[] = [root];
  const states: S[] = [initial];
  while (nodes.length > 0) {
    const node = nodes.pop() as N;
    const next = visitor(node, states.pop() as S);
    if (next === false) continue;
    const kids = children(node);
    if (!kids) continue;
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i];
      if (child === null || child === undefined) continue;
      nodes.push(child);
      states.push(next);
    }
  }
}

/**
 * {@link walkTree} with no carried value: a visitor that returns `false`
 * skips that node's children.
 *
 * @param root - The node to start from.
 * @param children - A node's children.
 * @param visitor - Called once per node.
 */
export function walkEach<N>(root: N, children: (node: N) => readonly (N | null)[] | undefined, visitor: (node: N) => void | false): void {
  walkTree(root, children, true, (node) => (visitor(node) === false ? false : true));
}

/** Returned by a {@link findInTree} visitor to skip a node's children. */
export const SKIP_CHILDREN: unique symbol = Symbol('skip children');

/**
 * The first answer a visitor gives in a pre-order walk, without recursion:
 * a visitor returns its answer to stop, null to keep looking (children
 * included), or {@link SKIP_CHILDREN} to keep looking but not under this node.
 *
 * @param root - The node to start from.
 * @param children - A node's children (null entries are skipped).
 * @param visitor - Called once per node until one answers.
 * @returns The first answer, or null when no node answers.
 */
export function findInTree<N, R>(
  root: N,
  children: (node: N) => readonly (N | null)[] | undefined,
  visitor: (node: N) => R | null | typeof SKIP_CHILDREN,
): R | null {
  const stack: N[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as N;
    const answer = visitor(node);
    if (answer === SKIP_CHILDREN) continue;
    if (answer !== null) return answer;
    const kids = children(node);
    if (!kids) continue;
    for (let i = kids.length - 1; i >= 0; i--) {
      const child = kids[i];
      if (child !== null && child !== undefined) stack.push(child);
    }
  }
  return null;
}

/** A callback `walkAST` calls on every node with its parent. */
export type ASTVisitor = (node: ASTNode, parent: ASTNode | null) => void;

/**
 * Depth-first walk of the AST, calling the visitor for each node.
 * @param root - The node the walk starts at (visited first, with a null parent).
 * @param visitor - Called on every node with its parent.
 */
export function walkAST(root: ASTNode, visitor: ASTVisitor): void {
  walkASTNodesWithState<ASTNode | null>(root, null, (node, parent) => {
    visitor(node, parent);
    return node;
  });
}
