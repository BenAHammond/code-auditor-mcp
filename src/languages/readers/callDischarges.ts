/**
 * Which calls in a function act on the value another call produced: the
 * evidence a usage pair needs before a consequent is an obligation of its
 * antecedent. `tx, _ := Begin(); tx.Commit()` and `const tx = await begin();
 * await tx.commit()` discharge `Begin` with `Commit`: the consequent is called
 * on the antecedent's result. `errors.Is(err, ErrX)` after `v, err := decode(b)`
 * does not: it reads the result, it is not called on it. Neither does a lock a
 * pure helper's caller happens to hold (`s.mu.Lock()` near `key(a, b)`).
 *
 * A consequent discharges an antecedent when the consequent's receiver root is
 * a name the antecedent's result was bound to. Two calls on one shared receiver
 * (`s.x()` and `s.y()` in a method) are not evidence: that is every call in the
 * method, and the receiver-bound pairs (`.Lock` → `.Unlock`) cover it.
 *
 * Shapes, both grammars (tree-sitter-go, tree-sitter-typescript):
 *   tx, err := Begin()         short_var_declaration / assignment_statement
 *   var tx = Begin()           var_spec
 *   const { a, b } = await f() variable_declarator (+ await_expression)
 *   tx = f()                   assignment_expression
 *   tx.Commit()                call(selector_expression | member_expression)
 */

import type { FunctionCall } from '../../types.js';
import type { ASTNode } from '../types.js';
import { walkAST, getLineAndColumn } from '../adapterBridge.js';
import type { FunctionRowSyntax } from './functionIndex.js';

export type { CallDischarge } from '../../facts/calls.js';
import type { CallDischarge } from '../../facts/calls.js';

/**
 * Every (antecedent, consequent) pair in a function where the consequent is
 * called on the antecedent's result.
 *
 * @param fn - The function node whose calls are paired.
 * @param source - The file source.
 * @param calls - The function's resolved calls (callee names keyed by position).
 * @param imported - Local names bound by imports (a package is no receiver).
 * @param syntax - The language's answers: a call's receiver root and the names its result is bound to.
 * @returns The discharges, each pair once.
 */
export function callDischarges(
  fn: ASTNode,
  source: string,
  calls: readonly FunctionCall[],
  imported: ReadonlySet<string>,
  syntax: Pick<FunctionRowSyntax, 'callReceiverRoot' | 'callResultNames'>,
): CallDischarge[] {
  const calleeAt = new Map(calls.map((c) => [`${c.line}:${c.column}`, c.callee]));
  const sites: { callee: string; root: string | null; binds: string[] }[] = [];
  // A call rooted at an import (`errors.Is`, `fmt.Sprintf`) is on a package, not a value.
  walkAST(fn, (n) => {
    // Every grammar the function index reads names a call `call_expression`.
    if (n.type !== 'call_expression') return;
    const { line, column } = getLineAndColumn(n);
    const callee = calleeAt.get(`${line}:${column}`);
    if (!callee) return;
    const root = syntax.callReceiverRoot(n, source);
    sites.push({ callee, root: root && !imported.has(root) ? root : null, binds: syntax.callResultNames(n, source) });
  });
  const seen = new Set<string>();
  const out: CallDischarge[] = [];
  for (const a of sites) {
    const values = new Set(a.binds);
    if (values.size === 0) continue;
    for (const c of sites) {
      if (c === a || c.callee === a.callee || !c.root || !values.has(c.root)) continue;
      const key = dischargeKey([a.callee, c.callee]);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([a.callee, c.callee]);
    }
  }
  return out;
}

/**
 * The lookup key of one discharge, as a set member.
 *
 * @param pair - The (antecedent, consequent) callee pair.
 * @returns The two callees joined by a NUL.
 */
export function dischargeKey(pair: CallDischarge): string {
  return `${pair[0]}\0${pair[1]}`;
}
