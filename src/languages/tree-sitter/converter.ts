/**
 * Convert tree-sitter TreeSitterNode → ASTNode
 *
 * Maps tree-sitter's S-expression node types (e.g. "function_declaration") to
 * the language-agnostic ASTNode format used by the LanguageAdapter interface.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { ASTNode, SourceLocation } from '../types.js';
import { registerRawNode } from './rawNode.js';

// ---------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------

/**
 * Convert a tree-sitter TreeSitterNode to an ASTNode.
 * The raw TreeSitterNode reference is preserved so adapters can access
 * tree-sitter-specific properties when needed.
 *
 * Iterative, with an explicit work stack: a recursive walk overflowed the call
 * stack on deeply nested expressions (a long `+` concatenation), and the reader
 * that called it then dropped the whole file's facts. The tree built is the same
 * either way: node types, ranges, child order and parent links.
 *
 * @param node - The tree-sitter node to convert (usually the root).
 * @param parent - The converted parent to link the result to, if any.
 * @param language - Unused; kept for callers that pass it.
 * @returns The converted node.
 */
export function toASTNode(
  node: TreeSitterNode,
  parent?: ASTNode,
  language: string = 'typescript'
): ASTNode {
  void language;
  const root = convertOne(node, parent);
  const work: Array<[TreeSitterNode, ASTNode]> = [[node, root]];
  for (let item = work.pop(); item; item = work.pop()) {
    const [raw, converted] = item;
    const childNodes = raw.children.filter(
      (c: TreeSitterNode) => c.isNamed || isSignificantAnonymous(c)
    );
    if (childNodes.length === 0) continue;
    converted.children = childNodes.map((c: TreeSitterNode) => {
      const child = convertOne(c, converted);
      work.push([c, child]);
      return child;
    });
  }
  return root;
}

/**
 * One node, without its children: type, range, location, raw-node link and
 * parent, in that property order.
 *
 * @param node - The tree-sitter node.
 * @param parent - The converted parent, if any.
 * @returns The converted node, children not yet attached.
 */
function convertOne(node: TreeSitterNode, parent: ASTNode | undefined): ASTNode {
  const astNode: ASTNode = {
    type: node.type,
    range: [node.startIndex, node.endIndex],
    location: toSourceLocation(node),
  };
  registerRawNode(astNode, node);
  if (parent) {
    astNode.parent = parent;
  }
  return astNode;
}

/**
 * Convert tree-sitter node position to 1-based SourceLocation.
 *
 * INVARIANT: All positions returned by this function are 1-based (line and column).
 * Tree-sitter uses 0-based positions internally; the conversion happens once here.
 * Callers MUST NOT add their own +1 compensations — doing so produces 2-based values.
 *
 * This is the single conversion point for the adapter boundary. All downstream
 * consumers (violation display, DB index, churn mapping, SARIF export, hook
 * contract validation) receive 1-based positions from this function.
  * @param node
  * @returns
 */
export function toSourceLocation(node: TreeSitterNode): SourceLocation {
  return {
    start: {
      line: node.startPosition.row + 1,
      column: node.startPosition.column + 1,
    },
    end: {
      line: node.endPosition.row + 1,
      column: node.endPosition.column + 1,
    },
  };
}

// ---------------------------------------------------------------------------
// Node type classification
// ---------------------------------------------------------------------------

/**
 * Check if a S-expression type string represents a function-like node.
  * @param type
  * @returns
 */
export function isFunctionType(type: string): boolean {
  switch (type) {
    case 'function_declaration':
    case 'function_expression':
    case 'arrow_function':
    case 'method_definition':
    case 'generator_function_declaration':
    case 'generator_function':
      return true;
    default:
      return false;
  }
}

/**
 * Check if a S-expression type string represents a class-like node.
  * @param type
  * @returns
 */
export function isClassType(type: string): boolean {
  switch (type) {
    case 'class_declaration':
    case 'class':
      return true;
    default:
      return false;
  }
}

/**
 * Check if a S-expression type string represents an import statement.
  * @param type
  * @returns
 */
export function isImportType(type: string): boolean {
  switch (type) {
    case 'import_statement':
    case 'import':
      return true;
    default:
      return false;
  }
}

/**
 * Check if a S-expression type string represents an export statement.
  * @param type
  * @returns
 */
export function isExportType(type: string): boolean {
  switch (type) {
    case 'export_statement':
      return true;
    default:
      return false;
  }
}

/**
 * Check if a S-expression type string represents a loop node.
  * @param type
  * @returns
 */
export function isLoopType(type: string): boolean {
  switch (type) {
    case 'for_statement':
    case 'for_in_statement':
    case 'while_statement':
    case 'do_statement':
      return true;
    default:
      return false;
  }
}

/**
 * Check if a S-expression type string represents a conditional.
  * @param type
  * @returns
 */
export function isConditionalType(type: string): boolean {
  switch (type) {
    case 'if_statement':
    case 'switch_statement':
    case 'ternary_expression':
    case 'switch_case':
      return true;
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Some anonymous (unnamed) nodes are significant for analysis —
 * operators, keywords, delimiters that carry semantic meaning.
 */
const SIGNIFICANT_ANONYMOUS_TYPES = new Set([
  '+', '-', '*', '/', '%', '**',
  '+=', '-=', '*=', '/=',
  '&&', '||', '??',
  '===', '!==', '==', '!=', '<', '>', '<=', '>=',
  ':', ';', ',',
  'async', 'await', 'export', 'default', 'static',
  'readonly', 'public', 'private', 'protected',
  '?', '.', '?.', '...',
]);

/**
 * Whether an unnamed node (punctuation, keyword) is kept as a child when
 * converting: the operators, modifiers and separators the analyzers read.
 *
 * @param node - An unnamed tree-sitter node.
 * @returns True when the converted tree keeps it.
 */
export function isSignificantAnonymous(node: TreeSitterNode): boolean {
  return SIGNIFICANT_ANONYMOUS_TYPES.has(node.type);
}
