/**
 * Is a string literal the *expected value* of a test assertion?
 *
 * `duplicate-string-literal` exists because, in source, one value written in
 * seven places is one value with seven homes, and one home is better. In a test,
 * the same literal asserted seven times is seven independent claims about what
 * the system under test produces — each failing separately, for its own reason.
 * Extracting it to a shared constant collapses those checks into one editable
 * definition: a wording change becomes a single edit that turns every assertion
 * green with nobody establishing the new wording is right in any of them.
 *
 * So the exemption turns on what the literal is FOR, not the file it sits in. A
 * fixture title, a setup string or a path repeated in a test file is still a
 * repeated value and stays reported; only a literal in an assertion's expected
 * position is exempt. This module decides that position from the AST alone,
 * through the `LanguageAdapter` seam (parent/children/type/text), so it runs
 * wherever the literal's tree is still alive (the `string-literals` producer and
 * the legacy per-AST detector).
 *
 * Recognised assertion shapes (TS/JS — the rule's only formats):
 *
 * - **Matcher chains**: any argument of a call whose callee chain roots in
 *   `expect(...)` / `expect.<x>(...)` or passes through `.should` — Jest/Vitest
 *   `expect(x).toBe("…")`, `.not.toContain("…")`, `.rejects.toThrow("…")`,
 *   `expect.stringContaining("…")`; chai `expect(x).to.equal("…")`,
 *   `.to.include("…")`, `x.should.equal("…")`.
 * - **Two-operand assertions** (`assert.equal/strictEqual/deepEqual/match/
 *   include/throws…`, chai `assert.include`, ava `t.is/deepEqual/regex/like/
 *   throws`, and bare helpers named `assert<Equal|Includes|Match|…>`): a literal
 *   passed directly (or inside an array/object literal) as the first or second
 *   argument. A later argument is the failure *message* — a label, not an
 *   expectation — and is not exempt.
 * - **Condition assertions** (`assert(…)`, `assert.ok`, `assertTrue`, `t.true`,
 *   `assertSome(xs, pred)`, and `expect(<condition>)` itself): a literal that is
 *   a comparison operand (`=== "…"`, `!== "…"`) or the argument of a
 *   string-matching method (`.includes("…")`, `.startsWith("…")`, `.match(…)`)
 *   anywhere inside the asserted expression — e.g.
 *   `assertTrue(res.warnings.some((w) => w.includes('missing field "commit"')))`.
 *   A literal that is merely *input* to the asserted expression
 *   (`expect(parse("…"))`) is a fixture value and is not exempt.
 *
 * The climb stops at the first statement or declaration boundary, so a literal
 * computed into a variable before an assertion (`const ok = xs.includes("…")`)
 * is not traced through the binding — the conservative direction: it stays
 * reported.
 */

import type { ASTNode, LanguageAdapter } from '../types.js';

/** Methods whose argument is the value a string/collection is checked against. */
const MATCHING_METHODS = new Set([
  'includes', 'startsWith', 'endsWith', 'match', 'matchAll', 'indexOf',
  'lastIndexOf', 'search', 'equals', 'contains', 'has',
]);

/** Comparison operators whose operands are the compared values. */
const COMPARISON_OPERATORS = new Set(['===', '!==', '==', '!=']);

/** Nodes a literal can sit inside while still being "the value passed". */
const VALUE_CONTAINERS = new Set([
  'parenthesized_expression', 'array', 'object', 'pair', 'as_expression',
  'satisfies_expression', 'non_null_expression', 'spread_element',
]);

/** A two-operand assertion's name (after any `assert` prefix): equality, inclusion, matching, throwing. */
const TWO_OPERAND_NAME = /equal|include|contain|match|regex|like|throws|rejects|same|^is$|^not$|^has|property|lengthOf|oneOf|startsWith|endsWith/i;

/** ava's `t.<x>` assertion methods. */
const AVA_METHODS = new Set([
  'is', 'not', 'deepEqual', 'notDeepEqual', 'like', 'regex', 'notRegex',
  'throws', 'throwsAsync', 'notThrows', 'notThrowsAsync', 'true', 'false',
  'truthy', 'falsy', 'assert',
]);

type AssertionKind = 'matcher' | 'two-operand' | 'condition';

/**
 * The identifiers along a callee chain, root first: `assert.strict.equal` →
 * `['assert', 'strict', 'equal']`; `expect(x).not.toBe` → `['expect()', 'not', 'toBe']`
 * (a call in the chain contributes its own callee's root name suffixed `()`).
 */
function calleeChain(callee: ASTNode, adapter: LanguageAdapter, source: string): string[] {
  const type = adapter.getNodeType(callee);
  if (type === 'identifier') return [adapter.getNodeText(callee, source)];
  if (type === 'member_expression') {
    const children = adapter.getChildren(callee).filter((c) => adapter.getNodeType(c) !== '.' && adapter.getNodeType(c) !== '?.');
    if (children.length < 2) return [];
    const object = children[0];
    const property = children[children.length - 1];
    return [...calleeChain(object, adapter, source), adapter.getNodeText(property, source)];
  }
  if (type === 'call_expression') {
    const fn = adapter.getChildren(callee)[0];
    if (!fn) return [];
    const inner = calleeChain(fn, adapter, source);
    return inner.length > 0 ? [...inner.slice(0, -1), `${inner[inner.length - 1]}()`] : [];
  }
  return [];
}

/** Classify a call by its callee: which kind of assertion it is, or null. */
function assertionKind(call: ASTNode, adapter: LanguageAdapter, source: string): AssertionKind | null {
  const callee = adapter.getChildren(call)[0];
  if (!callee) return null;
  const chain = calleeChain(callee, adapter, source);
  if (chain.length === 0) return null;
  const last = chain[chain.length - 1];

  if (chain.length === 1) {
    if (last === 'expect') return 'condition';
    if (/^assert/i.test(last)) {
      const rest = last.replace(/^assert_?/i, '');
      return rest !== '' && TWO_OPERAND_NAME.test(rest) ? 'two-operand' : 'condition';
    }
    return null;
  }

  // `expect(x)….toBe(…)`, `expect.stringContaining(…)`, `x.should.equal(…)`.
  const root = chain[0];
  if (root === 'expect' || root === 'expect()' || chain.slice(0, -1).some((n) => n === 'expect()' || n === 'should')) {
    return 'matcher';
  }
  // `assert.equal`, `assert.strict.equal`, `chai.assert.include`, `t.assert.equal`.
  if (chain.slice(0, -1).some((n) => n === 'assert')) {
    return TWO_OPERAND_NAME.test(last) ? 'two-operand' : 'condition';
  }
  // ava `t.is(…)`.
  if (chain.length === 2 && root === 't' && AVA_METHODS.has(last)) {
    return TWO_OPERAND_NAME.test(last) ? 'two-operand' : 'condition';
  }
  return null;
}

/** Index of `child` among `args`' argument nodes (commas and comments skipped). */
function argumentIndex(args: ASTNode, child: ASTNode, adapter: LanguageAdapter): number {
  const items = adapter.getChildren(args).filter((c) => {
    const t = adapter.getNodeType(c);
    return t !== ',' && t !== 'comment';
  });
  return items.findIndex((c) => c === child || (c.range[0] === child.range[0] && c.range[1] === child.range[1]));
}

/** True when `call` is `<x>.<matching method>(…)` (`w.includes("…")`). */
function isMatchingMethodCall(call: ASTNode, adapter: LanguageAdapter, source: string): boolean {
  const callee = adapter.getChildren(call)[0];
  if (!callee || adapter.getNodeType(callee) !== 'member_expression') return false;
  const children = adapter.getChildren(callee);
  const property = children[children.length - 1];
  return !!property && MATCHING_METHODS.has(adapter.getNodeText(property, source));
}

/** A node at which the upward climb stops: a statement, declaration or program. */
function isBoundary(type: string): boolean {
  return type === 'program'
    || type === 'statement_block'
    || type.endsWith('_statement')
    || type.endsWith('_declaration')
    || type === 'variable_declarator';
}

/**
 * True when the string literal `node` is the expected value of a test assertion
 * (see the module comment for the recognised shapes).
 *
 * @param node - A `string` / `template_string` node.
 * @param adapter - The language adapter that parsed it.
 * @param source - The file's source text.
 * @param memo - Optional, one per file: climb state → answer, so literals
 *   sharing ancestors climb them once.
 * @returns Whether the literal sits in an assertion's expected position.
 */
export function isAssertedExpectation(
  node: ASTNode,
  adapter: LanguageAdapter,
  source: string,
  memo?: Map<ASTNode, (boolean | undefined)[]>,
): boolean {
  // With a memo (one per file), every climb state passed records the answer,
  // so literals sharing ancestors climb them once (a deep `+` chain of
  // literals is otherwise quadratic).
  const climbed: [ASTNode, number][] = [];
  const answer = (result: boolean): boolean => {
    if (memo) {
      for (const [n, state] of climbed) {
        const entry = memo.get(n) ?? [];
        entry[state] = result;
        memo.set(n, entry);
      }
    }
    return result;
  };
  let cur = node;
  // Still the value itself (only containers between it and `cur`)?
  let direct = true;
  // Already seen in a compared position (comparison operand / matching-method argument)?
  let compared = false;

  for (let parent = adapter.getParent(cur); parent; cur = parent, parent = adapter.getParent(cur)) {
    // The rest of the climb depends only on (cur, direct, compared).
    const state = (direct ? 1 : 0) | (compared ? 2 : 0);
    const known = memo?.get(cur)?.[state];
    if (known !== undefined) return answer(known);
    climbed.push([cur, state]);
    const type = adapter.getNodeType(parent);
    if (isBoundary(type)) return answer(false);

    if (type === 'arguments') {
      const call = adapter.getParent(parent);
      if (!call || adapter.getNodeType(call) !== 'call_expression') { direct = false; continue; }
      const kind = assertionKind(call, adapter, source);
      if (kind === 'matcher') return answer(true);
      if (kind === 'two-operand') return answer(compared || (direct && argumentIndex(parent, cur, adapter) <= 1));
      if (kind === 'condition') return answer(compared);
      if (direct && isMatchingMethodCall(call, adapter, source)) compared = true;
      direct = false;
      parent = call; // continue the climb from the call itself
      continue;
    }

    if (type === 'binary_expression') {
      const op = adapter.getChildren(parent).find((c) => COMPARISON_OPERATORS.has(adapter.getNodeType(c)));
      if (direct && op) compared = true;
      direct = false;
      continue;
    }

    if (VALUE_CONTAINERS.has(type)) continue;
    direct = false;
  }
  return answer(false);
}
