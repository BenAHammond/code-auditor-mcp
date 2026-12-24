/**
 * TypeScript/JavaScript's cyclomatic complexity table: ESLint's `complexity`.
 * Each branch, loop, case, catch, ternary and `&&`/`||` adds one, and each
 * function is counted on its own (a nested function's branches are its own).
 */
import type { ComplexityGrammar } from '../complexity.js';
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
