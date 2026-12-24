/**
 * Go's release idiom, read from the tree: `s.mu.Lock(); defer s.mu.Unlock()`.
 * A method call that a `defer` runs at return is the release of the value it is
 * called on, and the methods called on that same value *before* the `defer`
 * are what it answers (`Lock` → `Unlock`, `Begin` → `Rollback`). A method called
 * after the `defer` (`rows.Next()` after `defer rows.Close()`) is a use, not an
 * acquire.
 *
 * Calls in a nested function literal are not the function's own (a goroutine
 * body runs elsewhere), except the body of a deferred one:
 * `defer func() { rows.Close() }()` releases `rows`.
 */

import { walkTree } from '../astWalk.js';
import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';

export type { DeferredRelease } from '../../facts/functionIndex.js';
import type { DeferredRelease } from '../../facts/functionIndex.js';

interface MethodCall {
  receiver: string;
  method: string;
  start: number;
  deferStart: number | null;
}

function methodCallOf(call: TreeSitterNode): { receiver: string; method: string } | null {
  const fn = call.childForFieldName('function');
  if (fn?.type !== 'selector_expression') return null;
  const operand = fn.childForFieldName('operand');
  const field = fn.childForFieldName('field');
  if (!operand || !field || operand.type === 'call_expression') return null;
  return { receiver: operand.text, method: field.text };
}

function collect(node: TreeSitterNode, root: TreeSitterNode, deferStart: number | null, out: MethodCall[]): void {
  // Iterative: a deep tree must not overflow the stack.
  walkTree<TreeSitterNode, { inDefer: number | null }>(node, (x) => x.namedChildren, { inDefer: deferStart }, (n, { inDefer: outerDefer }) => {
    if (n.type === 'func_literal' && n !== root && outerDefer === null) return false;
    const inDefer = n.type === 'defer_statement' ? n.startIndex : outerDefer;
    if (n.type === 'call_expression') {
      const call = methodCallOf(n);
      if (call) out.push({ ...call, start: n.startIndex, deferStart: inDefer });
    }
    return { inDefer };
  });
}

/**
 * The deferred releases of one Go function.
 *
 * @param fn The function or method declaration.
 * @param importNames The file's import names: a call rooted at a package
 *   (`log.Println`) is on no value.
 * @returns One entry per distinct deferred receiver/method, with the methods
 *   called on that receiver earlier in the function.
 */
export function goDeferredReleases(fn: ASTNode, importNames: ReadonlySet<string>): DeferredRelease[] {
  const root = getRawNode(fn);
  const calls: MethodCall[] = [];
  collect(root, root, null, calls);
  const onValue = calls.filter((c) => !importNames.has(c.receiver.split('.')[0]));
  const out = new Map<string, DeferredRelease>();
  for (const d of onValue) {
    if (d.deferStart === null) continue;
    const before = onValue
      .filter((c) => c.deferStart === null && c.receiver === d.receiver && c.start < d.deferStart!)
      .map((c) => c.method);
    const key = `${d.receiver}\u0000${d.method}`;
    const entry = out.get(key);
    if (entry) entry.after = [...new Set([...entry.after, ...before])];
    else out.set(key, { receiver: d.receiver, method: d.method, after: [...new Set(before)] });
  }
  return [...out.values()];
}
