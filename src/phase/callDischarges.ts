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

import type { FunctionCall } from '../types.js';
import type { ASTNode } from '../languages/types.js';
import { walkAST, getNodeText, getLineAndColumn } from '../languages/adapterBridge.js';

/** One discharge: `consequent` is called on the value `antecedent` produced. */
export type CallDischarge = readonly [antecedent: string, consequent: string];

const WRAPPERS = new Set(['await_expression', 'parenthesized_expression', 'non_null_expression', 'as_expression']);
const MEMBER = new Set(['selector_expression', 'member_expression']);
const PATTERN_NAMES = new Set(['identifier', 'shorthand_property_identifier_pattern']);

/** The leftmost identifier of a callee expression (`tx.Commit` → `tx`), or null. */
function rootOf(callee: ASTNode | undefined, source: string): string | null {
  let n = callee;
  while (n && (MEMBER.has(n.type) || WRAPPERS.has(n.type))) n = (n.children ?? [])[n.type === 'parenthesized_expression' ? 1 : 0];
  return n?.type === 'identifier' ? getNodeText(n, source) : null;
}

/** Every identifier a binding target declares (`tx`, `[a, b]`, `{ a, b: c }`), skipping `_`. */
function targetNames(target: ASTNode, source: string): string[] {
  const out: string[] = [];
  const visit = (n: ASTNode) => {
    // `{ a: b }` binds `b`, not the key `a`.
    if (n.type === 'pair_pattern') { const v = (n.children ?? []).at(-1); if (v) visit(v); return; }
    if (PATTERN_NAMES.has(n.type)) { const t = getNodeText(n, source); if (t !== '_') out.push(t); return; }
    for (const c of n.children ?? []) visit(c);
  };
  visit(target);
  return out;
}

/** The names a call's result is bound to, or none when it is not bound. */
function boundNames(call: ASTNode, source: string): string[] {
  let n = call;
  while (n.parent && WRAPPERS.has(n.parent.type)) n = n.parent;
  const p = n.parent;
  if (p?.type === 'expression_list') {
    const holder = p.parent;
    // `var tx = Begin()`: the names are the spec's identifiers, not a list.
    if (holder?.type === 'var_spec') {
      return (holder.children ?? []).filter((c) => c.type === 'identifier').map((c) => getNodeText(c, source)).filter((t) => t !== '_');
    }
    if (holder?.type !== 'short_var_declaration' && holder?.type !== 'assignment_statement') return [];
    const lists = (holder.children ?? []).filter((c) => c.type === 'expression_list');
    if (lists.length < 2 || lists[0] === p) return [];
    return targetNames(lists[0], source);
  }
  if (p?.type === 'variable_declarator' || p?.type === 'assignment_expression') {
    const target = (p.children ?? [])[0];
    return target && target !== n ? targetNames(target, source) : [];
  }
  return [];
}

/**
 * Every (antecedent, consequent) pair in a function where the consequent is
 * called on the antecedent's result.
 *
 * @param fn - The function node whose calls are paired.
 * @param source - The file source.
 * @param calls - The function's resolved calls (callee names keyed by position).
 * @param imported - Local names bound by imports (a package is no receiver).
 * @returns The discharges, each pair once.
 */
export function callDischarges(fn: ASTNode, source: string, calls: readonly FunctionCall[], imported: ReadonlySet<string>): CallDischarge[] {
  const calleeAt = new Map(calls.map((c) => [`${c.line}:${c.column}`, c.callee]));
  const sites: { callee: string; root: string | null; binds: string[] }[] = [];
  // A call rooted at an import (`errors.Is`, `fmt.Sprintf`) is on a package, not a value.
  walkAST(fn, (n) => {
    if (n.type !== 'call_expression') return;
    const { line, column } = getLineAndColumn(n);
    const callee = calleeAt.get(`${line}:${column}`);
    if (!callee) return;
    const fnNode = (n.children ?? [])[0];
    const root = fnNode && MEMBER.has(fnNode.type) ? rootOf(fnNode, source) : null;
    sites.push({ callee, root: root && !imported.has(root) ? root : null, binds: boundNames(n, source) });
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
