/**
 * TypeScript / JavaScript answers to the special-case walk: `if (x === A)`
 * guarding a lone `return B`.
 */
import type { ASTNode } from '../types.js';
import type { SpecialCaseSyntax } from '../readers/specialCases.js';

const FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function_declaration']);
const BRANCHES = new Set(['statement_block', 'return_statement', 'expression_statement']);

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

/** TypeScript / JavaScript syntax for findSpecialCases, and the reader's default for a language without its own. */
export const TS_SPECIAL_CASE_SYNTAX: SpecialCaseSyntax = {
  parametersOf: (n) => (FUNCTIONS.has(n.type) ? n.children?.find((c) => c.type === 'formal_parameters') : undefined),
  ifParts(n) {
    if (n.type !== 'if_statement') return null;
    const kids = n.children ?? [];
    const condition = kids.find((k) => k.type === 'parenthesized_expression' || k.type === 'binary_expression');
    return { condition, consequence: kids.find((k) => k !== condition && BRANCHES.has(k.type)) };
  },
  literalKind(n) {
    if (n.type === 'string') return 'string';
    if (n.type === 'template_string') return 'template';
    return n.type === 'number' || n.type === 'unary_expression' ? 'number' : null;
  },
  equalityOperands,
  soleReturn(consequence) {
    if (!consequence) return undefined;
    if (consequence.type === 'return_statement') return consequence;
    const statements = (consequence.children ?? []).filter((c) => !['{', '}', ';'].includes(c.type));
    return statements.length === 1 && statements[0].type === 'return_statement' ? statements[0] : undefined;
  },
  returnedValue: (ret) => (ret.children ?? []).find((c) => c.type !== 'return' && c.type !== ';'),
};
