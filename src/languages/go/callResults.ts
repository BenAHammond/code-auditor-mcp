/**
 * Go answers to the call-discharge questions: a call's receiver root
 * (`s.tx.Commit()` → `s`) and the names a `:=`, `=` or `var` binds its
 * results to (`tx, _ := db.Begin()` → `tx`).
 */
import type { ASTNode } from '../types.js';
import { getNodeText } from '../adapterBridge.js';

/**
 * The leftmost name of a call's selector callee.
 * @param call - A call_expression.
 * @param source - The file's source text.
 * @returns The root name (`tx` in `tx.Commit()`); null for a bare call or a root that is not a name.
 */
export function goCallReceiverRoot(call: ASTNode, source: string): string | null {
  let n = (call.children ?? [])[0];
  if (n?.type !== 'selector_expression') return null;
  while (n && (n.type === 'selector_expression' || n.type === 'parenthesized_expression')) n = (n.children ?? [])[n.type === 'parenthesized_expression' ? 1 : 0];
  return n?.type === 'identifier' ? getNodeText(n, source) : null;
}

/**
 * The names a call's results are bound to.
 * @param call - A call_expression.
 * @param source - The file's source text.
 * @returns The bound names, skipping `_`; empty when the results are not bound (or the call sits on the left).
 */
export function goCallResultNames(call: ASTNode, source: string): string[] {
  let n = call;
  while (n.parent?.type === 'parenthesized_expression') n = n.parent;
  const p = n.parent;
  if (p?.type !== 'expression_list') return [];
  const holder = p.parent;
  const names = (nodes: readonly ASTNode[]): string[] => nodes.filter((c) => c.type === 'identifier').map((c) => getNodeText(c, source)).filter((t) => t !== '_');
  // `var tx = Begin()`: the names are the spec's identifiers, not a list.
  if (holder?.type === 'var_spec') return names(holder.children ?? []);
  if (holder?.type !== 'short_var_declaration' && holder?.type !== 'assignment_statement') return [];
  const lists = (holder.children ?? []).filter((c) => c.type === 'expression_list');
  if (lists.length < 2 || lists[0] === p) return [];
  // Every identifier on the left, nested ones included (`s.tx, err = …` binds `s`).
  const out: string[] = [];
  const visit = (x: ASTNode): void => {
    if (x.type === 'identifier') { const t = getNodeText(x, source); if (t !== '_') out.push(t); return; }
    for (const c of x.children ?? []) visit(c);
  };
  visit(lists[0]);
  return out;
}
