/**
 * Code an edit short-circuits: statements made unreachable by an unconditional
 * terminator, and conditions made constant.
 *
 * - Unreachable code follows ESLint `no-unreachable` and go vet `unreachable`:
 *   a statement after `return`, `throw`, `break`, `continue` (Go: also `goto`
 *   and `panic(...)`) in the same block. Hoisted function declarations, `var`
 *   declarations without an initializer, type-only declarations and Go labeled
 *   statements (reachable by `goto`) are exempt.
 * - A constant condition follows ESLint `no-constant-condition` and
 *   `no-constant-binary-expression`: an `if`, ternary, `while` or `do`/`while`
 *   test that is a literal, or a logical expression that is always true
 *   (`x || true`) or always false (`x && false`). `while (true)` is exempt, as
 *   in ESLint's default `checkLoops: "allExceptWhileTrue"`.
 *
 * A conditional early return (`if (!items.length) return []`) leaves the code
 * after it reachable and is not reported.
 */
import type { ASTNode } from '../languages/types.js';

/** One short-circuit in a file. */
export interface ShortCircuit {
  kind: 'unreachable-code' | 'constant-condition';
  line: number;
  column: number;
  /** The terminator or condition as written. */
  construct: string;
  /** For unreachable code: the first and last lines that can no longer run. */
  unreachable?: { from: number; to: number };
  /** For a constant condition: the value it always has. */
  always?: boolean;
}

const TS_TERMINATORS = new Set(['return_statement', 'throw_statement', 'break_statement', 'continue_statement']);
const GO_TERMINATORS = new Set(['return_statement', 'break_statement', 'continue_statement', 'goto_statement']);
const TS_STATEMENT_LISTS = new Set(['statement_block', 'switch_case', 'switch_default']);
const TS_EXEMPT = new Set([
  'function_declaration', 'generator_function_declaration', 'type_alias_declaration',
  'interface_declaration', 'empty_statement', 'comment',
]);
const TS_TESTS = new Set(['if_statement', 'while_statement', 'do_statement']);
const TS_LITERALS = new Set(['true', 'false', 'number', 'string', 'null', 'undefined']);

type Truth = 'truthy' | 'falsy' | undefined;

/**
 * Every short-circuit in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The short-circuits, in source order.
 */
export function findShortCircuits(root: ASTNode, source: string, language: string): ShortCircuit[] {
  const go = language === 'go';
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);
  const out: ShortCircuit[] = [];
  const report = (kind: ShortCircuit['kind'], n: ASTNode, extra: Pick<ShortCircuit, 'unreachable' | 'always'> = {}): void => {
    out.push({ kind, line: n.location.start.line, column: n.location.start.column + 1, construct: text(n).split('\n')[0], ...extra });
  };

  const isTerminator = (n: ASTNode): boolean => {
    if (!go) return TS_TERMINATORS.has(n.type);
    if (GO_TERMINATORS.has(n.type)) return true;
    const call = n.type === 'expression_statement' ? n.children?.[0] : undefined;
    return call?.type === 'call_expression' && call.children?.[0]?.type === 'identifier' && text(call.children[0]) === 'panic';
  };
  const isStatement = (n: ASTNode): boolean => go
    ? /_statement$|_declaration$/.test(n.type) && n.type !== 'labeled_statement'
    : (/_statement$|_declaration$/.test(n.type) && !TS_EXEMPT.has(n.type) && !isBareVar(n));
  const isBareVar = (n: ASTNode): boolean => n.type === 'variable_declaration'
    && (n.children ?? []).every((c) => c.type !== 'variable_declarator' || !(c.children ?? []).some((d) => d.type === '='));

  const unreachableAfter = (list: ASTNode): void => {
    const kids = list.children ?? [];
    const at = kids.findIndex(isTerminator);
    if (at < 0) return;
    const dead = kids.slice(at + 1).filter(isStatement);
    if (dead.length === 0) return;
    report('unreachable-code', kids[at], { unreachable: { from: dead[0].location.start.line, to: dead[dead.length - 1].location.end.line } });
  };

  const truth = (n: ASTNode | undefined): Truth => {
    if (!n) return undefined;
    if (n.type === 'parenthesized_expression') return truth((n.children ?? []).find((c) => c.type !== '(' && c.type !== ')'));
    if (go) {
      if (n.type === 'true') return 'truthy';
      if (n.type === 'false') return 'falsy';
    } else if (TS_LITERALS.has(n.type)) {
      if (n.type === 'true') return 'truthy';
      if (n.type === 'false' || n.type === 'null' || n.type === 'undefined') return 'falsy';
      if (n.type === 'number') return Number(text(n)) === 0 ? 'falsy' : 'truthy';
      return text(n).length > 2 ? 'truthy' : 'falsy';
    }
    if (n.type === 'unary_expression' && text(n.children?.[0] ?? n) === '!') {
      const inner = truth(n.children?.[1]);
      return inner === 'truthy' ? 'falsy' : inner === 'falsy' ? 'truthy' : undefined;
    }
    if (n.type === 'binary_expression') {
      const [l, op, r] = n.children ?? [];
      const a = truth(l);
      const b = truth(r);
      const o = op ? text(op) : '';
      if (o === '||' && (a === 'truthy' || b === 'truthy')) return 'truthy';
      if (o === '&&' && (a === 'falsy' || b === 'falsy')) return 'falsy';
      if ((o === '||' || o === '&&') && a && b) return o === '||' ? (a === 'truthy' || b === 'truthy' ? 'truthy' : 'falsy') : (a === 'falsy' || b === 'falsy' ? 'falsy' : 'truthy');
    }
    return undefined;
  };
  const constantTest = (test: ASTNode | undefined, loop: boolean): void => {
    const value = truth(test);
    if (!test || !value) return;
    const bare = test.type === 'parenthesized_expression' ? (test.children ?? []).find((c) => c.type !== '(' && c.type !== ')') : test;
    if (loop && bare?.type === 'true') return;
    report('constant-condition', test, { always: value === 'truthy' });
  };

  const visit = (node: ASTNode): void => {
    if (go) {
      if (node.type === 'statement_list') unreachableAfter(node);
      if (node.type === 'if_statement') {
        const kids = node.children ?? [];
        const body = kids.findIndex((c) => c.type === 'block');
        constantTest(body > 0 ? kids[body - 1] : undefined, false);
      }
    } else {
      if (TS_STATEMENT_LISTS.has(node.type)) unreachableAfter(node);
      if (TS_TESTS.has(node.type)) {
        const test = (node.children ?? []).find((c) => c.type === 'parenthesized_expression');
        constantTest(test, node.type !== 'if_statement');
      } else if (node.type === 'ternary_expression') {
        constantTest(node.children?.[0], false);
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
