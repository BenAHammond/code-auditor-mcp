/**
 * Where a Go method writes its receiver's map fields, whether a receiver mutex
 * is held at each write, and what each of its `go` statements runs. The
 * `concurrency` rule reads it to report a map field written from a goroutine
 * with no lock held while other code writes the same map: Go's runtime aborts
 * on concurrent map writes.
 *
 * Shapes (tree-sitter-go):
 *   s.m[k] = v, s.m[k] += v, s.m[k]++   index_expression(selector(s, m)) as a target
 *   delete(s.m, k)                       call(identifier delete, selector(s, m), …)
 *   s.mu.Lock() / s.mu.Unlock()          call(selector(selector(s, mu), Lock))
 *   go func() { … }()                    go_statement(call(func_literal))
 *   go s.helper()                        go_statement(call(selector(s, helper)))
 *
 * Lock state is read in source order within one function or goroutine
 * literal: a Lock holds the lock until an Unlock that is not deferred. A block
 * that ends by leaving (return, break, continue, goto, panic) is read with its
 * own copy of the state, so the early `Unlock(); return` of a guard clause
 * does not release the lock for the statements after it.
 */

import type { ASTNode } from '../types.js';
import { getNodeText } from '../adapterBridge.js';

/** One write to a receiver map field. */
export interface GoMapWrite {
  field: string;
  line: number;
  /** A receiver mutex was locked, and not yet released, at the write. */
  locked: boolean;
}

/** What one `go` statement runs: the map writes in its literal and the receiver methods it calls. */
export interface GoGoroutineRun {
  line: number;
  writes: GoMapWrite[];
  calls: string[];
}

const LOCK_METHODS = new Set(['Lock', 'RLock']);
const UNLOCK_METHODS = new Set(['Unlock', 'RUnlock']);
const LEAVING = new Set(['return_statement', 'break_statement', 'continue_statement', 'goto_statement']);

/** Reading state for one function body or goroutine literal. */
interface Scope {
  depth: number;
  writes: GoMapWrite[];
  calls: Set<string>;
}

/** `recv.field` for a selector on the receiver, else null. */
function receiverField(n: ASTNode | undefined, receiver: string, source: string): string | null {
  if (n?.type !== 'selector_expression') return null;
  const [operand] = n.children ?? [];
  const field = (n.children ?? []).find((c) => c.type === 'field_identifier');
  if (operand?.type !== 'identifier' || getNodeText(operand, source) !== receiver || !field) return null;
  return getNodeText(field, source);
}

/** The receiver map field an index target writes (`s.m[k]`), else null. */
function indexedField(target: ASTNode | undefined, receiver: string, source: string): string | null {
  if (target?.type !== 'index_expression') return null;
  return receiverField(target.children?.[0], receiver, source);
}

/** True when a block's last statement leaves it (return, break, panic, …). */
function leaves(block: ASTNode, source: string): boolean {
  // Newer tree-sitter-go wraps a block's statements in a statement_list.
  const list = (block.children ?? []).find((c) => c.type === 'statement_list');
  const statements = ((list ?? block).children ?? []).filter((c) => c.type !== '{' && c.type !== '}' && c.type !== 'comment');
  const last = statements[statements.length - 1];
  if (!last) return false;
  if (LEAVING.has(last.type)) return true;
  const call = last.type === 'expression_statement' ? last.children?.[0] : undefined;
  return call?.type === 'call_expression' && getNodeText(call.children?.[0] ?? call, source) === 'panic';
}

/** The receiver method a call invokes on the receiver (`s.m()` → `m`), else null. */
function selfCall(call: ASTNode, receiver: string, source: string): string | null {
  return receiverField(call.children?.[0], receiver, source);
}

/** The lock method a call makes on a receiver mutex (`s.mu.Lock()` → `Lock`), else null. */
function lockMethod(call: ASTNode, receiver: string, source: string): string | null {
  const callee = call.children?.[0];
  if (callee?.type !== 'selector_expression') return null;
  if (receiverField(callee.children?.[0], receiver, source) === null) return null;
  const method = (callee.children ?? []).find((c) => c.type === 'field_identifier');
  return method ? getNodeText(method, source) : null;
}

/** Record the map writes a statement-level node makes. */
function recordWrite(n: ASTNode, receiver: string, source: string, scope: Scope): void {
  const line = n.location.start.line;
  if (n.type === 'assignment_statement' || n.type === 'inc_statement' || n.type === 'dec_statement') {
    const left = n.type === 'assignment_statement' ? n.children?.[0] : n;
    const targets = left?.type === 'expression_list' ? left.children ?? [] : n.type === 'assignment_statement' ? [left] : n.children ?? [];
    for (const t of targets) {
      const field = indexedField(t, receiver, source);
      if (field) scope.writes.push({ field, line, locked: scope.depth > 0 });
    }
    return;
  }
  if (n.type === 'call_expression' && getNodeText(n.children?.[0] ?? n, source) === 'delete') {
    const args = (n.children ?? []).find((c) => c.type === 'argument_list');
    const first = (args?.children ?? []).find((c) => c.type !== '(' && c.type !== ')' && c.type !== ',');
    const field = receiverField(first, receiver, source);
    if (field) scope.writes.push({ field, line, locked: scope.depth > 0 });
  }
}

/**
 * Read one scope (a function body or goroutine literal) in source order.
 *
 * @param node - The node to read.
 * @param receiver - The receiver's name.
 * @param source - The file source.
 * @param scope - The scope's reading state.
 * @param goroutines - Where each `go` statement met is recorded.
 * @param deferred - Whether `node` sits under a `defer`.
 */
function read(node: ASTNode, receiver: string, source: string, scope: Scope, goroutines: GoGoroutineRun[], deferred = false): void {
  if (node.type === 'go_statement') {
    goroutines.push(goroutineRun(node, receiver, source, goroutines));
    return;
  }
  if (node.type === 'block' && node.parent?.type !== 'function_declaration' && node.parent?.type !== 'method_declaration'
    && node.parent?.type !== 'func_literal' && leaves(node, source)) {
    const copy: Scope = { depth: scope.depth, writes: scope.writes, calls: scope.calls };
    for (const c of node.children ?? []) read(c, receiver, source, copy, goroutines, deferred);
    return;
  }
  recordWrite(node, receiver, source, scope);
  if (node.type === 'call_expression') {
    const method = lockMethod(node, receiver, source);
    if (method && LOCK_METHODS.has(method)) scope.depth++;
    else if (method && UNLOCK_METHODS.has(method) && !deferred) scope.depth = Math.max(0, scope.depth - 1);
    const self = selfCall(node, receiver, source);
    if (self) scope.calls.add(self);
  }
  const underDefer = deferred || node.type === 'defer_statement';
  for (const c of node.children ?? []) read(c, receiver, source, scope, goroutines, underDefer);
}

/** What one `go` statement runs. */
function goroutineRun(statement: ASTNode, receiver: string, source: string, goroutines: GoGoroutineRun[]): GoGoroutineRun {
  const call = (statement.children ?? []).find((c) => c.type === 'call_expression');
  const run: GoGoroutineRun = { line: statement.location.start.line, writes: [], calls: [] };
  if (!call) return run;
  const callee = call.children?.[0];
  if (callee?.type === 'func_literal') {
    const scope: Scope = { depth: 0, writes: [], calls: new Set() };
    const body = (callee.children ?? []).find((c) => c.type === 'block');
    if (body) read(body, receiver, source, scope, goroutines);
    run.writes = scope.writes;
    run.calls = [...scope.calls];
    return run;
  }
  const self = selfCall(call, receiver, source);
  if (self) run.calls = [self];
  return run;
}

/**
 * The receiver map writes of one method body and the `go` statements in it.
 *
 * @param body - The method's body block.
 * @param receiver - The receiver's name.
 * @param source - The file source.
 * @returns The writes made outside any goroutine, and what each goroutine runs.
 */
export function goMapWriteSummary(body: ASTNode, receiver: string, source: string): { mapWrites: GoMapWrite[]; goroutines: GoGoroutineRun[] } {
  const scope: Scope = { depth: 0, writes: [], calls: new Set() };
  const goroutines: GoGoroutineRun[] = [];
  read(body, receiver, source, scope, goroutines);
  return { mapWrites: scope.writes, goroutines };
}
