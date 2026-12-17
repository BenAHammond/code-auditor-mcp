/**
 * How a Go method uses its receiver: which fields it touches, which of its
 * receiver's mutex fields it locks and unlocks, and which of its receiver's
 * methods it calls. The `concurrency` rule reads this to learn which lock
 * guards a field (the one held by most methods that touch it) and to report a
 * method that touches the field without it.
 *
 * Shapes (tree-sitter-go):
 *   s.m[k]          → selector_expression(s, m)            a field access
 *   s.mu.Lock()     → call(selector(selector(s, mu), Lock)) a lock of `mu`
 *   s.helper(a)     → call(selector(s, helper))            a call of a method
 */

import type { ASTNode } from '../types.js';
import { walkAST, getNodeText } from '../adapterBridge.js';
import { baseTypeName } from '../typeName.js';
import { goMapWriteSummary, type GoMapWrite, type GoGoroutineRun } from './goMapWrites.js';

/** The receiver-use summary of one Go method (empty for a plain function). */
export interface GoReceiverAccess {
  /** The receiver's name and base type, or null for a function or an unnamed receiver. */
  receiver: { name: string; type: string } | null;
  /** Fields of the receiver read or written (`s.m`), excluding method calls. */
  fields: string[];
  /** Receiver fields locked with `Lock`/`RLock` (`s.mu.Lock()` → `mu`). */
  locks: string[];
  /** Receiver fields unlocked with `Unlock`/`RUnlock`, deferred or not. */
  unlocks: string[];
  /** Methods called on the receiver (`s.helper()` → `helper`). */
  selfCalls: string[];
  /** Writes to receiver map fields outside any goroutine, with the lock state at each (see goMapWrites.ts). */
  mapWrites: GoMapWrite[];
  /** What each `go` statement in the body runs. */
  goroutines: GoGoroutineRun[];
}

const LOCK_METHODS = new Set(['Lock', 'RLock']);
const UNLOCK_METHODS = new Set(['Unlock', 'RUnlock']);

const NONE: GoReceiverAccess = { receiver: null, fields: [], locks: [], unlocks: [], selfCalls: [], mapWrites: [], goroutines: [] };

/** The receiver's name and base type of a method declaration. */
function receiverOf(method: ASTNode, source: string): GoReceiverAccess['receiver'] {
  if (method.type !== 'method_declaration') return null;
  const list = (method.children ?? []).find((c) => c.type === 'parameter_list');
  const param = list && (list.children ?? []).find((c) => c.type === 'parameter_declaration');
  if (!param) return null;
  const nameNode = (param.children ?? []).find((c) => c.type === 'identifier');
  const typeNode = [...(param.children ?? [])].reverse().find((c) => c.type !== 'identifier');
  if (!nameNode || !typeNode) return null;
  const name = getNodeText(nameNode, source);
  if (name === '_') return null;
  return { name, type: baseTypeName(getNodeText(typeNode, source)) };
}

/** `operand.field` parts of a selector_expression. */
function selectorParts(sel: ASTNode, source: string): { operand: ASTNode | undefined; field: string | null } {
  const children = sel.children ?? [];
  const fieldNode = children.find((c) => c.type === 'field_identifier');
  return { operand: children[0], field: fieldNode ? getNodeText(fieldNode, source) : null };
}

/** True when `node` is the callee of its parent call_expression. */
function isCallee(node: ASTNode): boolean {
  return node.parent?.type === 'call_expression' && node.parent.children?.[0] === node;
}

/**
 * Summarize how a method body uses its receiver.
 *
 * @param method - The `method_declaration` (a function yields the empty summary).
 * @param body - Its body block.
 * @param source - The file source.
 * @returns The receiver, the fields touched, the locks taken and released, the self-calls,
 *   the map writes and what each goroutine runs.
 */
export function goReceiverAccess(method: ASTNode, body: ASTNode, source: string): GoReceiverAccess {
  const receiver = receiverOf(method, source);
  if (!receiver) return NONE;
  const fields = new Set<string>();
  const locks = new Set<string>();
  const unlocks = new Set<string>();
  const selfCalls = new Set<string>();
  walkAST(body, (n) => {
    if (n.type !== 'selector_expression') return;
    const { operand, field } = selectorParts(n, source);
    if (!field || operand?.type !== 'identifier' || getNodeText(operand, source) !== receiver.name) return;
    if (isCallee(n)) { selfCalls.add(field); return; }
    const outer = n.parent;
    if (outer?.type === 'selector_expression' && outer.children?.[0] === n && isCallee(outer)) {
      const method = selectorParts(outer, source).field ?? '';
      if (LOCK_METHODS.has(method)) { locks.add(field); return; }
      if (UNLOCK_METHODS.has(method)) { unlocks.add(field); return; }
    }
    fields.add(field);
  });
  const { mapWrites, goroutines } = goMapWriteSummary(body, receiver.name, source);
  return { receiver, fields: [...fields], locks: [...locks], unlocks: [...unlocks], selfCalls: [...selfCalls], mapWrites, goroutines };
}
