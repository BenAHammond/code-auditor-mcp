/**
 * The parse errors tree-sitter's error recovery left in a tree, read the same
 * way for every grammar. The walk is iterative: a deeply nested tree (a
 * 20,000-term concatenation) must not overflow the stack, and a subtree that
 * tree-sitter marks error-free is skipped rather than walked.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { ParseError } from '../types.js';
import { toSourceLocation } from './converter.js';

/** How much of an error node's text a parse error quotes. */
const EXCERPT_LENGTH = 50;

/**
 * Every `ERROR` node under `root`, in document order.
 *
 * @param root - The tree's root node.
 * @returns One parse error per error node.
 */
export function collectParseErrors(root: TreeSitterNode): ParseError[] {
  const errors: ParseError[] = [];
  const stack: TreeSitterNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || !node.hasError) continue;
    if (node.type === 'ERROR' || node.isError) {
      errors.push({
        message: `Parse error near "${node.text.slice(0, EXCERPT_LENGTH)}"`,
        location: toSourceLocation(node),
        severity: 'error',
      });
    }
    // Children are pushed last-first so they are visited in document order.
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child) stack.push(child);
    }
  }
  return errors;
}

/**
 * Visit every node under `root` depth-first, in document order, without
 * recursion.
 *
 * @param root - The node to start from.
 * @param visitor - Called once per node.
 */
export function walkTreeSitterNodes(root: TreeSitterNode, visitor: (node: TreeSitterNode) => void): void {
  const stack: TreeSitterNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    visitor(node);
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child) stack.push(child);
    }
  }
}
