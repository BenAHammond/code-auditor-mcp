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

/** The file a walk reads: its language and source text. */
interface Walk {
  go: boolean;
  source: string;
  out: ShortCircuit[];
}

const text = (w: Walk, n: ASTNode): string => w.source.slice(n.range[0], n.range[1]);

/** Record one short-circuit at node `n`. */
function report(w: Walk, kind: ShortCircuit['kind'], n: ASTNode, extra: Pick<ShortCircuit, 'unreachable' | 'always'> = {}): void {
  w.out.push({ kind, line: n.location.start.line, column: n.location.start.column + 1, construct: text(w, n).split('\n')[0], ...extra });
}

/** Whether `n` unconditionally leaves its block. */
function isTerminator(w: Walk, n: ASTNode): boolean {
  if (!w.go) return TS_TERMINATORS.has(n.type);
  if (GO_TERMINATORS.has(n.type)) return true;
  const call = n.type === 'expression_statement' ? n.children?.[0] : undefined;
  const callee = call?.type === 'call_expression' ? call.children?.[0] : undefined;
  return callee?.type === 'identifier' && text(w, callee) === 'panic';
}

/** A `var` declaration with no initializer: hoisted, so not unreachable. */
function isBareVar(n: ASTNode): boolean {
  return n.type === 'variable_declaration'
    && (n.children ?? []).every((c) => c.type !== 'variable_declarator' || !(c.children ?? []).some((d) => d.type === '='));
}

/** Whether `n` is a statement that would run if reached. */
function isStatement(w: Walk, n: ASTNode): boolean {
  if (!/_statement$|_declaration$/.test(n.type)) return false;
  return w.go ? n.type !== 'labeled_statement' : !TS_EXEMPT.has(n.type) && !isBareVar(n);
}

/** Report the first terminator in a statement list that has statements after it. */
function unreachableAfter(w: Walk, list: ASTNode): void {
  const kids = list.children ?? [];
  const at = kids.findIndex((k) => isTerminator(w, k));
  if (at < 0) return;
  const dead = kids.slice(at + 1).filter((k) => isStatement(w, k));
  if (dead.length === 0) return;
  report(w, 'unreachable-code', kids[at], { unreachable: { from: dead[0].location.start.line, to: dead[dead.length - 1].location.end.line } });
}

/** The expression inside parentheses, or the node itself. */
function unwrap(n: ASTNode | undefined): ASTNode | undefined {
  return n?.type === 'parenthesized_expression' ? (n.children ?? []).find((c) => c.type !== '(' && c.type !== ')') : n;
}

/** The truthiness of a literal, or undefined when `n` is not one. */
function literalTruth(w: Walk, n: ASTNode): Truth {
  if (n.type === 'true') return 'truthy';
  if (n.type === 'false') return 'falsy';
  if (w.go || !TS_LITERALS.has(n.type)) return undefined;
  if (n.type === 'null' || n.type === 'undefined') return 'falsy';
  if (n.type === 'number') return Number(text(w, n)) === 0 ? 'falsy' : 'truthy';
  return text(w, n).length > 2 ? 'truthy' : 'falsy';
}

/** The truthiness of a logical `||` / `&&` from its operands', when constant. */
function logicalTruth(op: string, a: Truth, b: Truth): Truth {
  const [absorbing, identity]: Truth[] = op === '||' ? ['truthy', 'falsy'] : op === '&&' ? ['falsy', 'truthy'] : [undefined, undefined];
  if (!absorbing) return undefined;
  if (a === absorbing || b === absorbing) return absorbing;
  return a && b ? identity : undefined;
}

/** The constant truthiness of an expression, or undefined when it varies. */
function truth(w: Walk, raw: ASTNode | undefined): Truth {
  const n = unwrap(raw);
  if (!n) return undefined;
  const literal = literalTruth(w, n);
  if (literal) return literal;
  const [first, second, third] = n.children ?? [];
  if (n.type === 'unary_expression' && first && text(w, first) === '!') {
    const inner = truth(w, second);
    return inner && (inner === 'truthy' ? 'falsy' : 'truthy');
  }
  if (n.type === 'binary_expression' && second) return logicalTruth(text(w, second), truth(w, first), truth(w, third));
  return undefined;
}

/** Report a test that is constant; a loop's bare `true` is the idiom ESLint allows. */
function constantTest(w: Walk, test: ASTNode | undefined, loop: boolean): void {
  const value = truth(w, test);
  if (!test || !value) return;
  if (loop && unwrap(test)?.type === 'true') return;
  report(w, 'constant-condition', test, { always: value === 'truthy' });
}

/** Check one node for both short-circuit shapes. */
function inspect(w: Walk, node: ASTNode): void {
  const kids = node.children ?? [];
  if (w.go) {
    if (node.type === 'statement_list') unreachableAfter(w, node);
    if (node.type === 'if_statement') {
      const body = kids.findIndex((c) => c.type === 'block');
      constantTest(w, body > 0 ? kids[body - 1] : undefined, false);
    }
    return;
  }
  if (TS_STATEMENT_LISTS.has(node.type)) unreachableAfter(w, node);
  if (TS_TESTS.has(node.type)) constantTest(w, kids.find((c) => c.type === 'parenthesized_expression'), node.type !== 'if_statement');
  else if (node.type === 'ternary_expression') constantTest(w, kids[0], false);
}

/**
 * Every short-circuit in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The short-circuits, in source order.
 */
export function findShortCircuits(root: ASTNode, source: string, language: string): ShortCircuit[] {
  const w: Walk = { go: language === 'go', source, out: [] };
  const visit = (node: ASTNode): void => {
    inspect(w, node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return w.out.sort((a, b) => a.line - b.line || a.column - b.column);
}
