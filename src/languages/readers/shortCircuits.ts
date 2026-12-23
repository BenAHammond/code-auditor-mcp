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
import type { ASTNode } from '../types.js';
import { GO_SHORT_CIRCUIT_SYNTAX } from '../go/shortCircuitSyntax.js';
import { TS_SHORT_CIRCUIT_SYNTAX } from '../typescript/shortCircuitSyntax.js';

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

/** A constant truthiness, or undefined when an expression varies. */
export type Truth = 'truthy' | 'falsy' | undefined;

/** Reads a node's source text. */
export type TextOf = (n: ASTNode) => string;

/** How a condition is built: the parts the walk folds into a constant truthiness. */
export type ConditionShape =
  | { kind: 'boolean'; value: boolean }
  | { kind: 'grouped'; inner: ASTNode }
  | { kind: 'not'; operand: ASTNode }
  | { kind: 'binary'; op: string; left: ASTNode | undefined; right: ASTNode | undefined };

/** What the short-circuit walk asks of a language's syntax. */
export interface ShortCircuitSyntax {
  /** Whether a node is a list of statements that run in order. */
  isStatementList(n: ASTNode): boolean;
  /** Whether a statement unconditionally leaves its block. */
  isTerminator(n: ASTNode, text: TextOf): boolean;
  /** Whether a node is a statement that would run if reached. */
  isStatement(n: ASTNode): boolean;
  /** The truthiness of a literal other than `true`/`false`, or undefined. */
  literalTruth(n: ASTNode, text: TextOf): Truth;
  /** How a condition node is built (boolean literal, grouping, `!`, binary
   *  operation), or undefined when it is something else. */
  condition(n: ASTNode, text: TextOf): ConditionShape | undefined;
  /** The conditions a node tests; `loop` when it is a loop's (where a bare
   *  `true` is the idiom ESLint allows). */
  tests(n: ASTNode): { test: ASTNode | undefined; loop: boolean }[];
}

/** Each language's syntax; a language with none of its own is read as TypeScript. */
const SYNTAX: Readonly<Record<string, ShortCircuitSyntax>> = { go: GO_SHORT_CIRCUIT_SYNTAX };

/** The file a walk reads: its syntax and source text. */
interface Walk {
  syntax: ShortCircuitSyntax;
  text: TextOf;
  out: ShortCircuit[];
}

/** Record one short-circuit at node `n`. */
function report(w: Walk, kind: ShortCircuit['kind'], n: ASTNode, extra: Pick<ShortCircuit, 'unreachable' | 'always'> = {}): void {
  w.out.push({ kind, line: n.location.start.line, column: n.location.start.column + 1, construct: w.text(n).split('\n')[0], ...extra });
}

/** Report the first terminator in a statement list that has statements after it. */
function unreachableAfter(w: Walk, list: ASTNode): void {
  const kids = list.children ?? [];
  const at = kids.findIndex((k) => w.syntax.isTerminator(k, w.text));
  if (at < 0) return;
  const dead = kids.slice(at + 1).filter((k) => w.syntax.isStatement(k));
  if (dead.length === 0) return;
  report(w, 'unreachable-code', kids[at], { unreachable: { from: dead[0].location.start.line, to: dead[dead.length - 1].location.end.line } });
}

/** The expression inside any parentheses, or the node itself. */
function unwrap(w: Walk, n: ASTNode | undefined): ASTNode | undefined {
  let cur = n;
  for (let shape = cur && w.syntax.condition(cur, w.text); shape?.kind === 'grouped'; shape = w.syntax.condition(cur, w.text)) cur = shape.inner;
  return cur;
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
  const n = unwrap(w, raw);
  if (!n) return undefined;
  const shape = w.syntax.condition(n, w.text);
  if (shape?.kind === 'boolean') return shape.value ? 'truthy' : 'falsy';
  const literal = w.syntax.literalTruth(n, w.text);
  if (literal) return literal;
  if (shape?.kind === 'not') {
    const inner = truth(w, shape.operand);
    return inner && (inner === 'truthy' ? 'falsy' : 'truthy');
  }
  if (shape?.kind === 'binary') return logicalTruth(shape.op, truth(w, shape.left), truth(w, shape.right));
  return undefined;
}

/** Report a test that is constant; a loop's bare `true` is the idiom ESLint allows. */
function constantTest(w: Walk, test: ASTNode | undefined, loop: boolean): void {
  const value = truth(w, test);
  if (!test || !value) return;
  const bare = unwrap(w, test);
  const shape = bare && w.syntax.condition(bare, w.text);
  if (loop && shape?.kind === 'boolean' && shape.value) return;
  report(w, 'constant-condition', test, { always: value === 'truthy' });
}

/**
 * Every short-circuit in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The short-circuits, in source order.
 */
export function findShortCircuits(root: ASTNode, source: string, language: string): ShortCircuit[] {
  const w: Walk = { syntax: SYNTAX[language] ?? TS_SHORT_CIRCUIT_SYNTAX, text: (n) => source.slice(n.range[0], n.range[1]), out: [] };
  const visit = (node: ASTNode): void => {
    if (w.syntax.isStatementList(node)) unreachableAfter(w, node);
    for (const { test, loop } of w.syntax.tests(node)) constantTest(w, test, loop);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return w.out.sort((a, b) => a.line - b.line || a.column - b.column);
}
