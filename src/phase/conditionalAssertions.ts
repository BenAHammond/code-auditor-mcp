/**
 * An assertion that runs only on some paths of a test, as eslint-plugin-jest
 * and @vitest/eslint-plugin `no-conditional-expect` define it: an `expect(...)`
 * inside an `if`, a ternary, a logical expression or a `catch` clause of a
 * `test`/`it` body, or inside a promise `.catch(...)` callback there. When the
 * path is not taken the test passes with the assertion never run. Extended to
 * node:assert and chai `assert(...)` / `assert.x(...)`.
 *
 * Not reported, as the rule does not: a `finally` block, a loop body, an
 * `expect(...).rejects` / `.resolves` chain, and an assertion inside a helper
 * function declared in the test (the rule judges the test body only).
 *
 * Narrower than the lint rule where an assertion runs on every path anyway:
 * an if/else (or ternary) whose every branch asserts, and an `if` whose
 * condition an earlier assertion in the same test already pinned
 * (`expect(r.type).toBe('ok'); if (r.type === 'ok') {…}`, TypeScript
 * narrowing after the check). Nor a catch whose try ends by failing (a throw or
 * `fail()` / `expect.fail()` / `assert.fail()` / `expect.unreachable()`): the
 * catch is then the only passing path. None can let the test pass unasserted.
 */
import type { ASTNode } from '../languages/types.js';

/** The construct an assertion is conditional on. */
export type AssertionGuard = 'if' | 'ternary' | 'logical' | 'catch' | 'promise-catch';

/** One conditional assertion. */
export interface ConditionalAssertion {
  line: number;
  column: number;
  /** The assertion's callee, e.g. `expect` or `assert.equal`. */
  call: string;
  guard: AssertionGuard;
}

const FUNCTIONS = new Set(['arrow_function', 'function_expression', 'function_declaration', 'method_definition', 'generator_function_declaration']);
const FAIL_CALLS = /^(fail|expect\.fail|assert\.fail|expect\.unreachable|assert\.unreachable|chai\.assert\.fail)$/;
const TEST_CALLS = /^(test|it)(\.(only|skip|concurrent|fails|todo|each\(.*\)))?$/s;

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/** The callee text of a call, without its arguments. */
function calleeOf(call: ASTNode, source: string): string {
  const fn = call.children?.[0];
  return fn ? textOf(source, fn) : '';
}

/** The innermost call of a member chain: `expect(x)` in `expect(x).not.toBe(y)`. */
function chainRoot(call: ASTNode): ASTNode {
  let cur = call;
  for (;;) {
    let fn = cur.children?.[0];
    while (fn?.type === 'member_expression' && fn.children?.[0]?.type === 'member_expression') fn = fn.children[0];
    const inner = fn?.type === 'member_expression' ? fn.children?.[0] : undefined;
    if (inner?.type !== 'call_expression') return cur;
    cur = inner;
  }
}

/** The assertion a call statement makes, or undefined. */
function assertionOf(call: ASTNode, source: string): string | undefined {
  const text = textOf(source, call);
  const root = chainRoot(call);
  const callee = root.type === 'call_expression' ? calleeOf(root, source) : '';
  if (callee === 'expect' || callee === 'expect.soft') return /\.(rejects|resolves)\b/.test(text) ? undefined : callee;
  if (/^assert(\.\w+)?$/.test(callee)) return callee;
  return undefined;
}

/**
 * Every conditional assertion in one parsed test file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The assertions, in source order.
 */
export function findConditionalAssertions(root: ASTNode, source: string): ConditionalAssertion[] {
  const out: ConditionalAssertion[] = [];
  /** The subjects (`expect(<subject>)`) the current test has asserted so far, in source order. */
  let asserted: string[] = [];
  /** Whether `n` holds an assertion outside nested functions. */
  const asserts = (n: ASTNode | undefined): boolean => {
    if (!n || FUNCTIONS.has(n.type)) return false;
    if (n.type === 'call_expression' && assertionOf(n, source)) return true;
    return (n.children ?? []).some(asserts);
  };
  /** Whether an earlier assertion in this test pinned something the condition reads. */
  const pinned = (cond: ASTNode | undefined): boolean => {
    const text = cond ? textOf(source, cond) : '';
    return asserted.some((subject) => subject.length >= 3 && text.includes(subject));
  };
  /** Visit each child of `n` under `guard`. */
  const visitAll = (n: ASTNode, inTest: boolean, guard: AssertionGuard | undefined): void => {
    for (const c of n.children ?? []) visit(c, inTest, guard);
  };

  /** Visit a call's arguments, entering each function argument as a body under `bodyGuard`. */
  const visitArgs = (args: ASTNode, guard: AssertionGuard | undefined, bodyGuard: AssertionGuard | undefined, freshTest: boolean): void => {
    for (const a of args.children ?? []) {
      if (!FUNCTIONS.has(a.type)) visit(a, true, guard);
      else {
        if (freshTest) asserted = [];
        visitBody(a, bodyGuard);
      }
    }
  };

  /**
   * Judge a call: enter a test's callback, record an assertion, or enter a
   * `.catch` callback. Returns whether the call was fully handled.
   */
  const visitCall = (n: ASTNode, inTest: boolean, guard: AssertionGuard | undefined): boolean => {
    const args = n.children?.find((c) => c.type === 'arguments');
    if (TEST_CALLS.test(calleeOf(n, source)) && args) {
      visitArgs(args, guard, undefined, true);
      return true;
    }
    if (!inTest) return false;
    // Top-down, the outermost call of a chain is reached first: judge it and stop.
    const assertion = assertionOf(n, source);
    if (assertion) {
      const subject = chainRoot(n).children?.find((c) => c.type === 'arguments')?.children?.find((c) => !['(', ')', ','].includes(c.type));
      if (subject) asserted.push(textOf(source, subject));
      if (guard) out.push({ line: n.location.start.line, column: n.location.start.column + 1, call: assertion, guard });
      return true;
    }
    // `p.catch((e) => expect(e)...)`: the callback runs only on rejection.
    const member = n.children?.[0];
    if (member?.type !== 'member_expression' || !/\.catch$/.test(textOf(source, member)) || !args) return false;
    visit(member, true, guard);
    visitArgs(args, guard, 'promise-catch', false);
    return true;
  };

  /** The guarding constructs of a test body, each visiting its own children. */
  const GUARDED: Record<string, (n: ASTNode, guard: AssertionGuard | undefined) => void> = {
    if_statement(n, guard) {
      const kids = n.children ?? [];
      const cond = kids.find((c) => c.type === 'parenthesized_expression');
      const branches = kids.filter((c) => c !== cond && c.type !== 'if' && c.type !== 'comment');
      // Every path asserts: an else exists and each branch holds an assertion; or the condition was asserted first.
      const everyPath = (branches.some((c) => c.type === 'else_clause') && branches.every(asserts)) || pinned(cond);
      for (const c of kids) visit(c, true, c === cond || everyPath ? guard : 'if');
    },
    ternary_expression(n, guard) {
      const [cond, ...rest] = (n.children ?? []).filter((c) => c.type !== '?' && c.type !== ':');
      if (cond) visit(cond, true, guard);
      const everyPath = (rest.length === 2 && rest.every(asserts)) || pinned(cond);
      for (const c of rest) visit(c, true, everyPath ? guard : 'ternary');
    },
    binary_expression(n, guard) {
      const [left, op, right] = n.children ?? [];
      if (!op || !['&&', '||', '??'].includes(op.type)) return visitAll(n, true, guard);
      visit(left, true, guard);
      visit(right, true, 'logical');
    },
    try_statement(n, guard) {
      // `try { await act(); throw new Error('should have thrown') } catch (e) { expect(e)… }`:
      // a try that ends by failing leaves the catch as the only passing path.
      const forced = endsByFailing(n.children?.find((c) => c.type === 'statement_block'));
      for (const c of n.children ?? []) {
        if (c.type === 'catch_clause') visitAll(c, true, forced ? guard : 'catch');
        else visit(c, true, guard);
      }
    },
  };

  /** Whether a block's last statement fails the test: a throw or a fail() call. */
  const endsByFailing = (block: ASTNode | undefined): boolean => {
    const last = (block?.children ?? []).filter((c) => !['{', '}', 'comment', ';'].includes(c.type)).pop();
    if (last?.type === 'throw_statement') return true;
    const call = last?.type === 'expression_statement' ? last.children?.find((c) => c.type === 'call_expression') : undefined;
    return call !== undefined && FAIL_CALLS.test(calleeOf(call, source));
  };

  /**
   * @param n - The node.
   * @param inTest - Whether `n` is in a test body (not inside a nested helper).
   * @param guard - The innermost guard between the test body and `n`.
   */
  const visit = (n: ASTNode, inTest: boolean, guard: AssertionGuard | undefined): void => {
    if (n.type === 'call_expression' && visitCall(n, inTest, guard)) return;
    // Outside a test, or in a helper declared in one (judged by its own callers): no guard applies.
    if (!inTest || FUNCTIONS.has(n.type)) return visitAll(n, false, undefined);
    const guarded = GUARDED[n.type];
    if (guarded) guarded(n, guard);
    else visitAll(n, true, guard);
  };
  /** Visit a function's body as a test body under `guard`. */
  const visitBody = (fn: ASTNode, guard: AssertionGuard | undefined): void => {
    for (const c of fn.children ?? []) visit(c, true, guard);
  };
  visit(root, false, undefined);
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
