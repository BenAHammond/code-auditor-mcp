/**
 * Go's answers to the short-circuit walk (go vet `unreachable`, a constant
 * `if`): `return`/`break`/`continue`/`goto` and a bare `panic(…)` leave the
 * block; only `true`/`false` are constant.
 */
import type { ASTNode } from '../types.js';
import type { ShortCircuitSyntax } from '../readers/shortCircuits.js';
import { cFamilyCondition } from '../tree-sitter/conditionShape.js';

const TERMINATORS = new Set(['return_statement', 'break_statement', 'continue_statement', 'goto_statement']);

/** Go's syntax for findShortCircuits: the reader picks it for files whose language is go. */
export const GO_SHORT_CIRCUIT_SYNTAX: ShortCircuitSyntax = {
  isStatementList: (n) => n.type === 'statement_list',
  isTerminator(n, text) {
    if (TERMINATORS.has(n.type)) return true;
    const call = n.type === 'expression_statement' ? n.children?.[0] : undefined;
    const callee = call?.type === 'call_expression' ? call.children?.[0] : undefined;
    return callee?.type === 'identifier' && text(callee) === 'panic';
  },
  isStatement: (n) => /_statement$|_declaration$/.test(n.type) && n.type !== 'labeled_statement',
  literalTruth: () => undefined,
  condition: cFamilyCondition,
  tests(n: ASTNode) {
    if (n.type !== 'if_statement') return [];
    const kids = n.children ?? [];
    const body = kids.findIndex((c) => c.type === 'block');
    return [{ test: body > 0 ? kids[body - 1] : undefined, loop: false }];
  },
};
