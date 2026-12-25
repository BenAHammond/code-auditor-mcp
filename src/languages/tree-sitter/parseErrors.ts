/**
 * The parse errors tree-sitter's error recovery left in a tree, read the same
 * way for every grammar. The walk is iterative: a deeply nested tree (a
 * 20,000-term concatenation) must not overflow the stack, and a subtree that
 * tree-sitter marks error-free is skipped rather than walked.
 */

import type { SyntaxNode, SyntaxPoint } from './syntaxTree.js';
import type { ParseError } from '../types.js';
import { toSourceLocation } from './converter.js';

/** How much of an error node's text a parse error quotes. */
const EXCERPT_LENGTH = 50;

/** What the error scan reads of a parser's own node (a tree-sitter node). */
export interface ParsedNode {
  readonly type: string;
  readonly isError: boolean;
  /** The node is, or contains, an error: tree-sitter's flag, which counts
   *  errors inside nodes no cursor visits, so it is read off the parse. */
  readonly hasError: boolean;
  readonly text: string;
  readonly startPosition: SyntaxPoint;
  readonly endPosition: SyntaxPoint;
  readonly childCount: number;
  child(index: number): ParsedNode | null;
}

/**
 * Every `ERROR` node under `root`, in document order. Runs on the parse
 * itself, before it is copied and freed: `hasError` prunes error-free
 * subtrees, so an error-free file costs one check.
 *
 * @param root - The parse's root node.
 * @returns One parse error per error node.
 */
export function collectParseErrors(root: ParsedNode): ParseError[] {
  const errors: ParseError[] = [];
  const stack: ParsedNode[] = [root];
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
export function walkTreeSitterNodes(root: SyntaxNode, visitor: (node: SyntaxNode) => void): void {
  const stack: SyntaxNode[] = [root];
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
