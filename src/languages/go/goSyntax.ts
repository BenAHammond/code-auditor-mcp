/**
 * The tree-sitter-go node shape the Go readers walk, and small readers of it
 * shared between them (SQL safety, identifier guards).
 */

import { rawListedArguments } from '../tree-sitter/callArguments.js';

/** The subset of a web-tree-sitter node the Go readers use. */
export interface GoSyntaxNode {
  readonly type: string;
  readonly text: string;
  readonly startIndex: number;
  /** The offset just past the node's last character (`startIndex + text.length`, without copying the text). */
  readonly endIndex: number;
  /** 0-based row and column of the node's first character. */
  readonly startPosition: { readonly row: number; readonly column: number };
  readonly parent: GoSyntaxNode | null;
  readonly namedChildren: readonly GoSyntaxNode[];
  childForFieldName(name: string): GoSyntaxNode | null;
  /** The parse the node belongs to, when the node carries it (a web-tree-sitter
   *  node does): one object per parse, so per-file facts can be keyed on it. */
  readonly tree?: { readonly rootNode: GoSyntaxNode };
}

const STRING_LITERALS = new Set(['interpreted_string_literal', 'raw_string_literal']);

/**
 * Is this node a Go string literal (interpreted `"…"` or raw `` `…` ``)?
 *
 * @param node The tree-sitter-go node to test.
 * @returns True for either string literal form.
 */
export function isGoStringLiteral(node: GoSyntaxNode): boolean {
  return STRING_LITERALS.has(node.type);
}

/**
 * A string literal's text without its delimiters.
 *
 * @param node An interpreted or raw string literal.
 * @returns The text between its quotes, escapes unprocessed.
 */
export function literalText(node: GoSyntaxNode): string {
  return node.text.slice(1, -1);
}

/**
 * The expression inside any number of parentheses.
 *
 * @param node Any expression.
 * @returns The innermost non-parenthesized expression.
 */
export function unparen(node: GoSyntaxNode): GoSyntaxNode {
  let n = node;
  while (n.type === 'parenthesized_expression' && n.namedChildren.length === 1) n = n.namedChildren[0];
  return n;
}

/**
 * The source text of what a call calls: `f`, `db.Exec`.
 *
 * @param call A `call_expression`.
 * @returns The callee's text, or '' when it has none.
 */
export function calleeText(call: GoSyntaxNode): string {
  return call.childForFieldName('function')?.text ?? '';
}

/**
 * A call's arguments, without punctuation or comments.
 *
 * @param call A `call_expression`.
 * @returns The argument expressions in order.
 */
export function callArguments(call: GoSyntaxNode): GoSyntaxNode[] {
  return rawListedArguments(call.childForFieldName('arguments'));
}

/**
 * The function declaration, method or closure a node is in.
 *
 * @param node Any node.
 * @returns The nearest enclosing function node, or null at package level.
 */
export function enclosingFunction(node: GoSyntaxNode): GoSyntaxNode | null {
  for (let n = node.parent; n; n = n.parent) {
    if (n.type === 'function_declaration' || n.type === 'method_declaration' || n.type === 'func_literal') return n;
  }
  return null;
}

/**
 * The root of the file a node is in.
 *
 * @param node Any node.
 * @returns The file's `source_file` node.
 */
export function sourceFile(node: GoSyntaxNode): GoSyntaxNode {
  // A web-tree-sitter node reaches its root in one step; climbing `parent`
  // crosses into WASM once per level, for every call judged.
  const root = node.tree?.rootNode;
  if (root) return root;
  let n = node;
  while (n.parent) n = n.parent;
  return n;
}
