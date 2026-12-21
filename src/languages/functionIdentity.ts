/**
 * Which function encloses a node, as a coordinate: the walk shared by the
 * readers that key facts on their enclosing function (string literals, schema
 * usages, data-access loops). Built on the generic LanguageAdapter (getParent,
 * isMethod, getNodeName) plus the TypeScript function node kinds.
 */

import type { ASTNode, LanguageAdapter } from './types.js';

/**
 * Identity of the function enclosing a node: its 1-based start coordinate plus
 * an optional declaration name. Function identity is a *coordinate*, not a name
 * — the source position is what uniquely and stably distinguishes one anonymous
 * arrow from another on the same line, where a name (or the full body text)
 * cannot. Display name is a separate, nullable field.
 *
 * The coordinate is never null: a top-level usage (outside any function) carries
 * its own start coordinate rather than NULL, so two top-level usages in the same
 * file are distinct keys instead of collapsing into one absent-coordinate bucket.
 * `filePath` makes the coordinate self-contained across files.
 */
export interface FunctionIdentity {
  /** Absolute path of the source file — makes the coordinate self-contained. */
  filePath: string;
  /** Enclosing function's 1-based start line; for a top-level usage, the usage's own line. */
  startLine: number;
  /** Enclosing function's 1-based start column; for a top-level usage, the usage's own column. */
  startColumn: number;
  /** Declaration name (e.g. `function foo`, `method bar`); null when anonymous or top level. */
  name: string | null;
  /** True when the node is outside any function (the coordinate is then the usage's own). */
  topLevel: boolean;
}

/** The TypeScript-family syntax kinds that open a function scope (methods
 *  of any language are recognised by `adapter.isMethod` instead). */
export const FUNCTION_NODE_TYPES: ReadonlySet<string> = new Set([
  'arrow_function',
  'function_declaration',
  'function_expression',
  'generator_function_declaration',
  'generator_function',
  'method_definition',
]);

/**
 * Walk up the AST from `node` to the enclosing function or method and return its
 * identity (start coordinate + nullable declaration name). A top-level identity
 * means the node is outside any function; it carries the node's own coordinate
 * (so top-level usages stay distinct) rather than NULL.
 *
 * This is the single definition — UniversalDataAccessAnalyzer imports it rather
 * than carrying a divergent copy (the old copies differed only in whether the
 * walk started at `node` or `parent(node)`, which is equivalent for every real
 * call site, all of which hand in a leaf or call node, never a function node).
 * @param node The AST node to start walking from.
 * @param adapter The language adapter for parent/type traversal.
 * @param filePath The file path recorded in the identity.
 * @returns The enclosing function's identity (or a top-level identity).
 */
export function findEnclosingFunctionIdentity(
  node: ASTNode,
  adapter: LanguageAdapter,
  filePath: string,
): FunctionIdentity {
  let current: ASTNode | null = node;
  while (current) {
    const type = adapter.getNodeType(current);
    if (FUNCTION_NODE_TYPES.has(type) || adapter.isMethod(current)) {
      return {
        filePath,
        startLine: current.location.start.line,
        startColumn: current.location.start.column,
        name: adapter.getNodeName(current),
        topLevel: false,
      };
    }
    current = adapter.getParent(current);
  }
  return {
    filePath,
    startLine: node.location.start.line,
    startColumn: node.location.start.column,
    name: null,
    topLevel: true,
  };
}

/**
 * Stable symbol component for an identity: the declaration name when present,
 * else a coordinate fallback (`fn:<line>:<column>`), else "top-level". Used by
 * analyzers that key symbols on the enclosing function; never source text.
 */
export function functionIdentityLabel(id: FunctionIdentity): string {
  if (id.topLevel) return 'top-level';
  return id.name ?? `fn:${id.startLine}:${id.startColumn}`;
}
