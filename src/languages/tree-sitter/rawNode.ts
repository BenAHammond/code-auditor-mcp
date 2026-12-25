/**
 * Adapter-internal syntax-node retention.
 *
 * `ASTNode` deliberately declares no syntax-node member: nothing outside
 * `src/languages/` may hold (or reach) the node a parse produced. Adapters
 * still need it for their own work (named-field access, node identity,
 * complexity over the full subtree), so each converted `ASTNode` carries its
 * syntax node under a symbol private to this module, read only through the
 * accessor below — exported from within `src/languages/`, never from the
 * package entry point. The node is the plain syntax tree's (syntaxTree.ts),
 * not a handle into the parser.
 */

import type { SyntaxNode } from './syntaxTree.js';
import type { ASTNode } from '../types.js';

/** The key the syntax node is kept under. Module-private: only this file's
 *  accessors reach it, and symbol keys are skipped by JSON, Object.keys and
 *  for…in, so the node never leaks into a report or a serialized fact. A
 *  property read, where a WeakMap lookup per access was 7% of an audit. */
const SYNTAX_NODE: unique symbol = Symbol('syntax node');

/** An `ASTNode` as the converter makes it: carrying its syntax node. */
interface BackedASTNode extends ASTNode {
  [SYNTAX_NODE]?: SyntaxNode;
}

/** Register the syntax node backing an `ASTNode` (called by `toASTNode`). */
export function registerRawNode(astNode: ASTNode, raw: SyntaxNode): void {
  (astNode as BackedASTNode)[SYNTAX_NODE] = raw;
}

/**
 * Return the tree-sitter node backing an `ASTNode`.
 *
 * Every `ASTNode` an adapter walks came from `toASTNode`, which registers its
 * raw node, so this is always present in adapter code. The one synthetic node
 * (`SAFE_STRING_NODE`) is short-circuited by identity before any raw access.
 * Throwing here — rather than returning `undefined` and letting strict-null
 * checks surface a soft miss deep in a traversal — keeps the adapter's
 * "raw is always present" invariant explicit.
 *
 * @param node The `ASTNode` whose backing tree-sitter node is requested.
 * @returns The registered tree-sitter node.
 */
export function getRawNode(node: ASTNode): SyntaxNode {
  const raw = (node as BackedASTNode)[SYNTAX_NODE];
  if (!raw) {
    throw new Error('ASTNode is not backed by a registered tree-sitter node');
  }
  return raw;
}
