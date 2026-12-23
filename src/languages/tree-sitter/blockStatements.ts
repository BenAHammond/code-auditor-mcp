/**
 * Reading a tree-sitter function's top-level statements as
 * {@link BlockStatement}s, given one grammar's statement vocabulary. Each
 * language module supplies the vocabulary; nothing here names a grammar node.
 */
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { FunctionBlock } from '../../facts/symbols.js';
import { rankBlocks, type BlockKind, type BlockStatement } from '../readers/functionBlocks.js';
import type { ASTNode } from '../types.js';
import { getRawNode } from './rawNode.js';

/** One grammar's statement vocabulary, for {@link largestBlocksWith}. */
export interface BlockGrammar {
  /** Statement node type → its kind. */
  readonly kinds: Readonly<Record<string, BlockKind>>;
  /** Comment node types, skipped. */
  readonly comments: ReadonlySet<string>;
  /** Body node types that hold statements; any other body is one expression (an arrow's value). */
  readonly statementBodies: ReadonlySet<string>;
  /** A node type the grammar wraps a body's statements in (Go's `statement_list`). */
  readonly statementList?: string;
  /** Expression-body node types that are the function's returned value. */
  readonly returnedValues?: ReadonlySet<string>;
  /** True when the node is, or holds, markup (JSX). */
  readonly returnsMarkup?: (node: TreeSitterNode) => boolean;
}

/** One node as a block statement, with `kind` overriding the vocabulary's. */
function statementOf(node: TreeSitterNode, grammar: BlockGrammar, kind: BlockKind | null): BlockStatement {
  return {
    kind,
    typeName: node.type,
    text: node.text,
    returnsMarkup: kind === 'return' && (grammar.returnsMarkup?.(node) ?? false),
    line: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
  };
}

/** The statements directly in a function's body. */
function topLevelStatements(fn: TreeSitterNode, grammar: BlockGrammar): BlockStatement[] {
  const body = fn.childForFieldName('body');
  if (!body) return [];
  // An expression body (`() => (<div>…</div>)`) is one block: the value returned.
  if (!grammar.statementBodies.has(body.type)) {
    const kind = grammar.returnedValues?.has(body.type) ? 'return' : (grammar.kinds[body.type] ?? null);
    return [statementOf(body, grammar, kind)];
  }
  let statements = body.namedChildren.filter((n): n is TreeSitterNode => n !== null && !grammar.comments.has(n.type));
  if (grammar.statementList && statements.length === 1 && statements[0].type === grammar.statementList) {
    statements = statements[0].namedChildren.filter((n): n is TreeSitterNode => n !== null && !grammar.comments.has(n.type));
  }
  return statements.map((n) => statementOf(n, grammar, grammar.kinds[n.type] ?? null));
}

/**
 * A function's largest top-level blocks (see {@link rankBlocks}), its
 * statements read with one grammar's vocabulary.
 *
 * @param fn - The function's tree-sitter node.
 * @param grammar - The language's statement vocabulary.
 * @returns The blocks, or an empty list when no block dominates.
 */
export function largestBlocksWith(fn: TreeSitterNode, grammar: BlockGrammar): FunctionBlock[] {
  return rankBlocks(fn.startPosition.row + 1, fn.endPosition.row + 1, topLevelStatements(fn, grammar));
}

/**
 * {@link largestBlocksWith} for an adapter's wrapped node.
 *
 * @param fn - The function's AST node.
 * @param grammar - The language's statement vocabulary.
 * @returns The blocks, or nothing when the node has no tree-sitter node behind it (a hand-built test AST).
 */
export function functionBlocksOf(fn: ASTNode, grammar: BlockGrammar): FunctionBlock[] {
  let raw: TreeSitterNode;
  try {
    raw = getRawNode(fn);
  } catch {
    return [];
  }
  return largestBlocksWith(raw, grammar);
}
