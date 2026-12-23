/**
 * TypeScript / JavaScript answers to the short-circuit walk (ESLint
 * `no-unreachable`, `no-constant-condition`): hoisted declarations and a bare
 * `var` after a terminator still count as reachable; literals have JS
 * truthiness.
 */
import type { ASTNode } from '../types.js';
import type { ShortCircuitSyntax } from '../readers/shortCircuits.js';
import { cFamilyCondition } from '../tree-sitter/conditionShape.js';

const TERMINATORS = new Set(['return_statement', 'throw_statement', 'break_statement', 'continue_statement']);
const STATEMENT_LISTS = new Set(['statement_block', 'switch_case', 'switch_default']);
const EXEMPT = new Set([
  'function_declaration', 'generator_function_declaration', 'type_alias_declaration',
  'interface_declaration', 'empty_statement', 'comment',
]);
const TESTS = new Set(['if_statement', 'while_statement', 'do_statement']);
const LITERALS = new Set(['number', 'string', 'null', 'undefined']);

/** A `var` declaration with no initializer: hoisted, so not unreachable. */
function isBareVar(n: ASTNode): boolean {
  return n.type === 'variable_declaration'
    && (n.children ?? []).every((c) => c.type !== 'variable_declarator' || !(c.children ?? []).some((d) => d.type === '='));
}

/** TypeScript / JavaScript syntax for findShortCircuits, and the reader's default for a language without its own. */
export const TS_SHORT_CIRCUIT_SYNTAX: ShortCircuitSyntax = {
  isStatementList: (n) => STATEMENT_LISTS.has(n.type),
  isTerminator: (n) => TERMINATORS.has(n.type),
  isStatement: (n) => /_statement$|_declaration$/.test(n.type) && !EXEMPT.has(n.type) && !isBareVar(n),
  literalTruth(n, text) {
    if (!LITERALS.has(n.type)) return undefined;
    if (n.type === 'null' || n.type === 'undefined') return 'falsy';
    if (n.type === 'number') return Number(text(n)) === 0 ? 'falsy' : 'truthy';
    return text(n).length > 2 ? 'truthy' : 'falsy';
  },
  condition: cFamilyCondition,
  tests(n) {
    const kids = n.children ?? [];
    if (TESTS.has(n.type)) return [{ test: kids.find((c) => c.type === 'parenthesized_expression'), loop: n.type !== 'if_statement' }];
    if (n.type === 'ternary_expression') return [{ test: kids[0], loop: false }];
    return [];
  },
};
