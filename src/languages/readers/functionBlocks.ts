/**
 * The largest top-level blocks of a function body: where a long function
 * could be split. Read from any tree-sitter grammar by node shape (a `body`
 * field holding statements), so TypeScript, Go and Lua share it.
 */
import type { FunctionBlock } from '../../facts/symbols.js';
import type { ASTNode } from '../types.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { getRawNode } from '../tree-sitter/rawNode.js';

/** A tree-sitter node, as the readers hold it. */
export type RawNode = TreeSitterNode;

const LOOPS = /^(for|for_in|for_of|while|do|repeat|for_range|range)_?(statement|clause)?$/;
const SWITCHES = /^(switch|expression_switch|type_switch|select)_statement$/;
const DECLARATIONS = /^(lexical_declaration|variable_declaration|short_var_declaration|var_declaration|local_variable_declaration|const_declaration)$/;

/** The statements directly in a function's body (unwrapping Go's statement_list). */
function topLevelStatements(fn: RawNode): RawNode[] {
  const body = fn.childForFieldName('body');
  if (!body) return [];
  const statements = body.namedChildren.filter((n) => n.type !== 'comment');
  if (statements.length === 1 && statements[0].type === 'statement_list') return statements[0].namedChildren;
  // An expression body (`() => (<div>…</div>)`) is one block: the value returned.
  if (!/block|statement/.test(body.type)) return [body];
  return statements;
}

/** The first line of a node's text, cut at `(` or `=` and shortened. */
function head(text: string, cut: RegExp): string {
  const first = text.split('\n')[0];
  const at = first.search(cut);
  const shown = (at > 0 ? first.slice(0, at) : first).trim();
  return shown.length > 40 ? `${shown.slice(0, 37)}…` : shown;
}

/** True when the node is, or within two wrappers holds, a JSX element or fragment. */
function returnsJsx(node: RawNode, depth = 0): boolean {
  if (/^jsx_(element|self_closing_element|fragment)$/.test(node.type)) return true;
  return depth < 2 && node.namedChildren.some((c) => returnsJsx(c, depth + 1));
}

/** What a reader calls the block: `a \`switch\``, `\`useEffect(…)\``, `the returned JSX`. */
function labelOf(node: RawNode): string {
  const t = node.type;
  if (t === 'if_statement') return 'an `if`';
  if (SWITCHES.test(t)) return 'a `switch`';
  if (LOOPS.test(t)) return 'a loop';
  if (t === 'try_statement') return 'a `try`';
  if (t === 'return_statement' || /^jsx_|parenthesized_expression/.test(t)) return returnsJsx(node) ? 'the returned JSX' : 'the `return`';
  if (DECLARATIONS.test(t)) return `\`${head(node.text, /=|:=/)} = …\``;
  if (t === 'expression_statement' || t === 'function_call' || t === 'call_expression') return `\`${head(node.text, /\(/)}(…)\``;
  if (t === 'defer_statement' || t === 'go_statement') return `a \`${t.split('_')[0]}\``;
  return t.replace(/_/g, ' ');
}

/**
 * A function's three largest top-level blocks that each span at least a tenth
 * of it and 15 lines, largest first.
 *
 * @param fn - The function's AST node.
 * @returns The blocks, or an empty list when no block dominates.
 */
export function largestBlocks(fn: ASTNode): FunctionBlock[] {
  let raw: RawNode;
  try {
    raw = getRawNode(fn);
  } catch {
    return []; // not backed by a tree-sitter node (a hand-built test AST)
  }
  return largestBlocksOfRaw(raw);
}

/**
 * {@link largestBlocks} for a reader that already holds the tree-sitter node (Lua).
 *
 * @param raw - The function's tree-sitter node.
 * @returns The blocks, or an empty list when no block dominates.
 */
export function largestBlocksOfRaw(raw: RawNode): FunctionBlock[] {
  const total = raw.endPosition.row - raw.startPosition.row + 1;
  return topLevelStatements(raw)
    .map((n) => ({ node: n, span: n.endPosition.row - n.startPosition.row + 1 }))
    .filter(({ span }) => span >= 15 && span * 10 >= total)
    .sort((a, b) => b.span - a.span)
    .slice(0, 3)
    .map(({ node }) => ({ label: labelOf(node), line: node.startPosition.row + 1, endLine: node.endPosition.row + 1 }));
}
