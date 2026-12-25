/**
 * Synchronous facade over tree-sitter LanguageAdapter.
 *
 * All public functions assert that tree-sitter parsers have been initialized
 * (entry points MUST call initParsers() first). An uninitialized call is a
 * programmer error and throws — the adapterBridge is never meant to recover.
 *
 * This module replaces the old TypeScript compiler API utils (astParser.ts,
 * astUtils.ts) with tree-sitter-powered equivalents that work through the
 * LanguageAdapter interface.
 */

import { walkASTNodes } from './astWalk.js';
import { collectParseErrors } from './tree-sitter/parseErrors.js';
import type { AST, ASTNode, SourceLocation } from './types.js';
import { LanguageRegistry } from './LanguageRegistry.js';
import { toASTNode } from './tree-sitter/converter.js';
import { getRawNode } from './tree-sitter/rawNode.js';
import { cyclomaticComplexity } from './complexity.js';
import { TS_COMPLEXITY } from './typescript/complexitySyntax.js';
import { getParser, isInitialized } from './tree-sitter/parser.js';
import { parseJsonSource } from './json/JsonAdapter.js';

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

function assertInitialized(): void {
  if (!isInitialized()) {
    throw new Error(
      'Tree-sitter parsers not initialized. Call initParsers() before using adapterBridge.'
    );
  }
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

/**
 * Parse a file synchronously into an AST.
 * Returns null on failure (no exceptions for parse errors).
 * @param content
 * @param filePath
 * @returns
 */
export function parseFile(filePath: string, content: string): AST | null {
  assertInitialized();

  const registry = LanguageRegistry.getInstance();
  const adapter = registry.getAdapterForFile(filePath);
  if (!adapter) return null;

  // adapter.parse() is async per the interface, but the tree-sitter implementation
  // is entirely synchronous. We call it via a sync path through the parser directly.
  return parseWithTreeSitter(filePath, content);
}

/**
 * Direct tree-sitter parse — bypasses the async adapter interface.
 *
 * `.json` is the one non-tree-sitter format (Spec 68 Amendment 1): it is parsed
 * by the position-preserving {@link JsonAdapter}, so it routes to
 * {@link parseJsonSource} rather than a tree-sitter grammar (no JSON grammar
 * ships in this repository).
 */
function parseWithTreeSitter(filePath: string, content: string): AST | null {
  if (filePath.toLowerCase().endsWith('.json')) {
    const { root, errors } = parseJsonSource(content);
    return { root, language: 'json', filePath, errors, dispose: () => {} };
  }
  const isTsx = filePath.endsWith('.tsx') || filePath.endsWith('.jsx');
  const isGo = filePath.endsWith('.go');
  const isCss = filePath.endsWith('.css');
  const isScss = filePath.endsWith('.scss');
  const isLua = filePath.toLowerCase().endsWith('.lua');
  const lang = isGo ? 'go'
    : isLua ? 'lua'
    : isTsx ? 'tsx'
    : isCss ? 'css'
    : isScss ? 'scss'
    : 'typescript';
  const grammarKey = lang;

  const parser = getParser(grammarKey, isTsx && !isGo && !isLua);
  const tree = parser.parse(content);
  if (!tree) return null;

  const root = toASTNode(tree.rootNode, undefined, lang);

  const errors: Array<{ message: string; location: SourceLocation; severity: 'error' | 'warning' }> = [];
  errors.push(...collectParseErrors(tree.rootNode));

  return { root, language: lang, filePath, errors, dispose: () => tree.delete() };
}

// ---------------------------------------------------------------------------
// Traversal
// ---------------------------------------------------------------------------

/**
 * Walk an AST depth-first, calling visitor for each node.
 * @param depth
 * @param root
 * @param visitor
 */
export function walkAST(
  root: ASTNode,
  visitor: (node: ASTNode, depth: number) => void,
  depth: number = 0
): void {
  walkASTNodes(root, (node, below) => visitor(node, depth + below));
}


// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Find all ASTNode matching a predicate.
 * @param ast
 * @param predicate
 * @returns
 */
export function findNodes(
  ast: ASTNode,
  predicate: (node: ASTNode) => boolean
): ASTNode[] {
  const results: ASTNode[] = [];
  walkAST(ast, (node) => {
    if (predicate(node)) results.push(node);
  });
  return results;
}


// ---------------------------------------------------------------------------
// Node information
// ---------------------------------------------------------------------------

/**
 * Get the source text for an ASTNode given the full source code.
 */
export function getNodeText(node: ASTNode, sourceCode: string): string {
  return sourceCode.slice(node.range[0], node.range[1]);
}

/**
 * Get a 1-based line and column from an ASTNode's start position.
 */
/**
 * Return 1-based line and column for an ASTNode.
 *
 * toSourceLocation() already converts tree-sitter 0-based positions to 1-based,
 * so no additional +1 compensation is needed here. Adding one would produce
 * 2-based values (a double compensation).
 * @param node
 * @returns
 */
export function getLineAndColumn(node: ASTNode): { line: number; column: number } {
  return {
    line: node.location.start.line,
    column: node.location.start.column,
  };
}


// ---------------------------------------------------------------------------
// Type checks (string-based — no SyntaxKind enum)
// ---------------------------------------------------------------------------














// ---------------------------------------------------------------------------
// Modifier helpers
// ---------------------------------------------------------------------------





// ---------------------------------------------------------------------------
// Node name extraction
// ---------------------------------------------------------------------------


/**
 * Resolve a tree-sitter field name to its backing `ASTNode` child.
 *
 * Field children are always named nodes, so they already appear in
 * `node.children`; the field→child mapping is resolved through the raw node
 * (which never leaves this module), and the matching `ASTNode` is returned so
 * callers can read it via `getNodeText`/`getNodeName` without holding a
 * parser-specific node. Returns `undefined` when the field is absent.
 *
 * @param node The AST node whose field child should be resolved.
 * @param field The tree-sitter field name to look up.
 * @returns The matching `ASTNode` child, or `undefined` when absent.
 */
export function getFieldNode(node: ASTNode, field: string): ASTNode | undefined {
  const raw = getRawNode(node);
  const rawChild = typeof raw?.childForFieldName === 'function'
    ? raw.childForFieldName(field)
    : null;
  if (!rawChild) return undefined;
  // web-tree-sitter returns fresh JS wrappers per access, so match the field
  // child against `node.children` by node id (stable within a tree) rather
  // than object identity.
  const rawChildId = rawChild.id;
  return node.children?.find((c) => getRawNode(c).id === rawChildId);
}

// ---------------------------------------------------------------------------
// Parameter count
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Complexity
// ---------------------------------------------------------------------------

/**
 * Calculate a TypeScript/JavaScript function's cyclomatic complexity by
 * counting its decision points (the shared `cyclomaticComplexity` over the
 * TypeScript table), stopping at nested functions as ESLint's `complexity` does.
 * A Go function is counted by the Go adapter's table (go/complexitySyntax.ts).
 * @param node - The function-like node.
 * @returns 1 plus its own decision points.
 */
export function calculateComplexity(node: ASTNode): number {
  return cyclomaticComplexity(getRawNode(node), TS_COMPLEXITY);
}

// ---------------------------------------------------------------------------
// Body text extraction
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Import extraction (synchronous convenience)
// ---------------------------------------------------------------------------



