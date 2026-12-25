import { getRawNode } from '../tree-sitter/rawNode.js';
import type { ASTNode } from '../types.js';

/**
 * A TypeScript-family call made only on a branch for one named element of a
 * `for…of`/`for…in` loop (`if (domain === 'usage-pair')`, `case 'usage-pair':`
 * on a key the loop binds) runs for that element, not for every item. Go's
 * loop-call walk skips the same shape (`goRepeatingLoops`).
 */

type Raw = NonNullable<ReturnType<typeof getRawNode>>;

const LITERALS = new Set(['string', 'number', 'true', 'false', 'null']);

/** The names a `for (const [a, b] of …)` header binds. */
function headerNames(loop: Raw): Set<string> {
  const names = new Set<string>();
  const left = loop.childForFieldName('left');
  const visit = (__n: Raw | null): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [Raw | null][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [Raw | null];
      const __next: [Raw | null][] = [];
      const __queue = (q0: Raw | null): void => { __next.push([q0]); };
      ((): void => {
        if (!n) return;
        if (n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern') names.add(n.text);
        for (const child of n.namedChildren) if (child?.type !== 'property_identifier') __queue(child);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  visit(left);
  return names;
}

/** The parentheses' contents, or the node. */
function unwrap(n: Raw | null): Raw | null {
  return n?.type === 'parenthesized_expression' ? n.namedChildren[0] ?? null : n;
}

/** The variable an `x === 'literal'` condition tests, if it is one. */
function comparedToLiteral(condition: Raw | null): string | undefined {
  const c = unwrap(condition);
  if (c?.type !== 'binary_expression') return undefined;
  const op = c.childForFieldName('operator')?.text;
  if (op !== '===' && op !== '==') return undefined;
  const [left, right] = [c.childForFieldName('left'), c.childForFieldName('right')];
  if (left?.type === 'identifier' && right && LITERALS.has(right.type)) return left.text;
  if (right?.type === 'identifier' && left && LITERALS.has(left.type)) return right.text;
  return undefined;
}

/** The variable a `switch (x)` tests, for a case naming a literal. */
function switchedOnLiteral(clause: Raw): string | undefined {
  const value = clause.childForFieldName('value');
  if (!value || !LITERALS.has(value.type)) return undefined;
  const subject = unwrap(clause.parent?.parent?.childForFieldName('value') ?? null);
  return subject?.type === 'identifier' ? subject.text : undefined;
}

/**
 * True when `call` sits, inside `loop`, on a branch taken for one named
 * element of the loop's own binding.
 *
 * @param call - The call inside the loop.
 * @param loop - The loop around it.
 * @returns Whether the call runs for one element, not per item.
 */
export function branchesOnOneElement(call: ASTNode, loop: ASTNode): boolean {
  const loopRaw = getRawNode(loop);
  if (loopRaw?.type !== 'for_in_statement') return false;
  const names = headerNames(loopRaw);
  if (names.size === 0) return false;
  let child = getRawNode(call);
  for (let n = child?.parent ?? null; n && n.id !== loopRaw.id; child = n, n = n.parent) {
    if (n.type === 'if_statement' && child?.id === n.childForFieldName('consequence')?.id) {
      const tested = comparedToLiteral(n.childForFieldName('condition'));
      if (tested && names.has(tested)) return true;
    }
    if (n.type === 'switch_case') {
      const tested = switchedOnLiteral(n);
      if (tested && names.has(tested)) return true;
    }
  }
  return false;
}
