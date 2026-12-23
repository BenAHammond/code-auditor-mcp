/**
 * TypeScript / JavaScript answers to the call-discharge questions: a call's
 * receiver root (`(await tx).commit()` → `tx`) and the names a declaration or
 * assignment binds its result to (`const { a, b: c } = await f()` → `a`, `c`).
 */
import type { ASTNode } from '../types.js';
import { getNodeText } from '../adapterBridge.js';

const WRAPPERS = new Set(['await_expression', 'parenthesized_expression', 'non_null_expression', 'as_expression']);
const PATTERN_NAMES = new Set(['identifier', 'shorthand_property_identifier_pattern']);

/**
 * The leftmost name of a call's member callee.
 * @param call - A call_expression.
 * @param source - The file's source text.
 * @returns The root name (`tx` in `tx.commit()`); null for a bare call or a root that is not a name.
 */
export function tsCallReceiverRoot(call: ASTNode, source: string): string | null {
  let n = (call.children ?? [])[0];
  if (n?.type !== 'member_expression') return null;
  while (n && (n.type === 'member_expression' || WRAPPERS.has(n.type))) n = (n.children ?? [])[n.type === 'parenthesized_expression' ? 1 : 0];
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

/**
 * The names a call's result is bound to by a declarator or assignment.
 * @param call - A call_expression.
 * @param source - The file's source text.
 * @returns The bound names, skipping `_`; empty when the result is not bound.
 */
export function tsCallResultNames(call: ASTNode, source: string): string[] {
  let n = call;
  while (n.parent && WRAPPERS.has(n.parent.type)) n = n.parent;
  const p = n.parent;
  if (p?.type !== 'variable_declarator' && p?.type !== 'assignment_expression') return [];
  const target = (p.children ?? [])[0];
  return target && target !== n ? targetNames(target, source) : [];
}
