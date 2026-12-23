/**
 * Go answers to the special-case walk: `if x == A` guarding a lone
 * `return B` (its first non-nil result).
 */
import type { ASTNode } from '../types.js';
import type { SpecialCaseSyntax } from '../readers/specialCases.js';

const FUNCTIONS = new Set(['function_declaration', 'method_declaration', 'func_literal']);
const BRANCHES = new Set(['block', 'return_statement', 'expression_statement']);

/** Strip parentheses around an expression. */
function unwrap(n: ASTNode | undefined): ASTNode | undefined {
  let c = n;
  while (c?.type === 'parenthesized_expression') c = c.children?.find((k) => k.type !== '(' && k.type !== ')');
  return c;
}

/** The operands of `A == B` / `A === B`, through parentheses. */
function equalityOperands(condition: ASTNode | undefined, text: (n: ASTNode) => string): [ASTNode | undefined, ASTNode | undefined] | null {
  const c = unwrap(condition);
  if (c?.type !== 'binary_expression') return null;
  const [left, op, right] = c.children ?? [];
  return op && ['===', '=='].includes(text(op)) ? [left, right] : null;
}

/** Go's syntax for findSpecialCases: the reader picks it for files whose language is go. */
export const GO_SPECIAL_CASE_SYNTAX: SpecialCaseSyntax = {
  parametersOf: (n) => (FUNCTIONS.has(n.type) ? n.children?.find((c) => c.type === 'parameter_list') : undefined),
  ifParts(n) {
    if (n.type !== 'if_statement') return null;
    const kids = n.children ?? [];
    const condition = kids.find((k) => k.type === 'parenthesized_expression' || k.type === 'binary_expression');
    return { condition, consequence: kids.find((k) => k !== condition && BRANCHES.has(k.type)) };
  },
  literalKind(n) {
    if (n.type === 'interpreted_string_literal' || n.type === 'raw_string_literal') return 'string';
    return n.type === 'int_literal' || n.type === 'float_literal' || n.type === 'unary_expression' ? 'number' : null;
  },
  equalityOperands,
  soleReturn(consequence) {
    if (!consequence) return undefined;
    if (consequence.type === 'return_statement') return consequence;
    const list = consequence.children?.find((c) => c.type === 'statement_list') ?? consequence;
    const statements = (list.children ?? []).filter((c) => !['{', '}', ';'].includes(c.type));
    return statements.length === 1 && statements[0].type === 'return_statement' ? statements[0] : undefined;
  },
  returnedValue(ret) {
    const value = (ret.children ?? []).find((c) => c.type !== 'return' && c.type !== ';');
    return value?.type === 'expression_list' ? (value.children ?? []).find((c) => c.type !== ',' && c.type !== 'nil') : value;
  },
};
