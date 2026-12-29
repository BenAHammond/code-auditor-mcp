/**
 * AST Parser Utilities
 * Provides tree-sitter-based AST parsing and analysis utilities
 *
 * Core functionality for parsing TypeScript/JavaScript/Go files and
 * extracting information for code analysis.
 *
 * This module replaces the old TypeScript compiler API with tree-sitter
 * via the adapter bridge. Consumers receive AST/ASTNode instead of
 * ts.SourceFile/ts.Node.
 */

import { promises as fs } from 'fs';
import {
  parseFile,
  walkAST,
} from '../adapterBridge.js';
import { getNodeName } from './tsDeclarations.js';
import type { AST, ASTNode } from '../types.js';

// ---------------------------------------------------------------------------
// Re-export adapter bridge functions for consumers that already import from here
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// AST parse result
// ---------------------------------------------------------------------------

/**
 * The result of parsing one source file: its AST and any parse errors with
 * their positions.
 */
export interface ParseResult {
  ast: AST;
  errors: Array<{ message: string; line?: number; column?: number }>;
}

// ---------------------------------------------------------------------------
// Import / Export information (legacy types from astParser.ts)
// ---------------------------------------------------------------------------

/**
 * One exported symbol of a file (the legacy astParser shape): its name, what
 * kind of declaration it is, whether it is the default export, and its line.
 */
export interface ExportInfo {
  name: string;
  type: 'function' | 'class' | 'interface' | 'type' | 'const' | 'let' | 'var' | 'enum';
  isDefault: boolean;
  line: number;
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

/**
 * Parse a TypeScript/JavaScript/Go file and return AST.
 *
 * @param filePath - The path of the file to parse.
 * @returns The parsed AST plus any parse errors.
 */
export async function parseTypeScriptFile(filePath: string): Promise<ParseResult> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const ast = parseFile(filePath, content);

    if (!ast) {
      return {
        ast: { root: { type: 'program', range: [0, 0], location: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } } }, language: 'typescript', filePath, errors: [], dispose: () => {} },
        errors: [{ message: `Unsupported file type: ${filePath}` }],
      };
    }

    return {
      ast,
      errors: ast.errors.map(e => ({
        message: e.message,
        // collectErrors applies +1 for 0→1-based conversion; positions are 1-based here.
        line: e.location.start.line,
        column: e.location.start.column,
      })),
    };
  } catch (error) {
    return {
      ast: { root: { type: 'program', range: [0, 0], location: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } } }, language: 'typescript', filePath, errors: [], dispose: () => {} },
      errors: [{ message: `Failed to read file: ${error}` }],
    };
  }
}

// ---------------------------------------------------------------------------
// Extract exports
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Find nodes by type
// ---------------------------------------------------------------------------

/**
 * Kept for backward compatibility — returns ASTNode[] where each node's type
 * matches one of the provided type strings.
 *
 * @param ast - The AST node to search within.
 * @param kind - The tree-sitter node type to match.
 * @returns All matching AST nodes.
 */
export function findNodesByKind(
  ast: ASTNode,
  kind: string
): ASTNode[] {
  const results: ASTNode[] = [];
  walkAST(ast, (node) => {
    if (node.type === kind) results.push(node);
  });
  return results;
}

// ---------------------------------------------------------------------------
// Node helpers
// ---------------------------------------------------------------------------
export { getNodeName };
