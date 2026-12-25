/**
 * TypeScript/JavaScript's cyclomatic complexity table: ESLint's `complexity`.
 * Each branch, loop, case, catch, ternary and `&&`/`||` adds one, and each
 * function is counted on its own (a nested function's branches are its own).
 */
import { cyclomaticComplexity, type ComplexityGrammar } from '../complexity.js';
import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { isFunctionType } from '../tree-sitter/converter.js';

/** ESLint `complexity` decision points over tree-sitter-typescript. */
export const TS_COMPLEXITY: ComplexityGrammar = {
  decisions: new Set([
    'if_statement',
    'for_statement',
    'for_in_statement',
    'while_statement',
    'do_statement',
    'switch_case',
    'ternary_expression',
    'catch_clause',
  ]),
  operators: new Set(['&&', '||']),
  body: 'statement_block',
  isBoundary: isFunctionType,
};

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
