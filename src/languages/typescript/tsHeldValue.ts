/**
 * A TypeScript function that first returns a value it already holds — a cache
 * hit — runs what follows only on a miss:
 *
 *   const hit = cache.get(id); if (hit) return hit;      // or `if (hit !== undefined)`
 *   if (cache.has(id)) return cache.get(id)!;
 *   const row = rows[id]; if (row) return row;
 *
 * The line that check ends on lets `loop-queries` tell a query a loop pays for
 * on every pass from one it pays for only on a miss (as `goHeldValueLine`).
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

type Raw = ReturnType<typeof getRawNode>;

/** `X.get(…)` / `X.has(…)` → the method name; anything else → null. */
function lookupMethod(node: Raw | null | undefined): string | null {
  if (node?.type !== 'call_expression') return null;
  const fn = node.childForFieldName('function');
  return fn?.type === 'member_expression' ? fn.childForFieldName('property')?.text ?? null : null;
}

/** `const v = X.get(k)` / `const v = X[k]` → `v`. */
function heldName(statement: Raw): string | null {
  if (statement.type !== 'lexical_declaration' && statement.type !== 'variable_declaration') return null;
  const declarators = statement.namedChildren.filter((c) => c?.type === 'variable_declarator');
  if (declarators.length !== 1) return null;
  const name = declarators[0]!.childForFieldName('name');
  let value = declarators[0]!.childForFieldName('value');
  if (value?.type === 'await_expression') value = value.namedChildren[0] ?? null;
  const isLookup = lookupMethod(value) === 'get' || value?.type === 'subscript_expression';
  return name?.type === 'identifier' && isLookup ? name.text : null;
}

function mentions(node: Raw, name: string): boolean {
  if (node.type === 'identifier' && node.text === name) return true;
  return node.namedChildren.some((c) => c !== null && mentions(c, name));
}

/** The statement returns (a block whose last statement is a return, or a bare return). */
function returns(node: Raw | null | undefined): Raw | null {
  if (!node) return null;
  if (node.type === 'return_statement') return node;
  if (node.type === 'statement_block') return returns(node.namedChildren[node.namedChildCount - 1]);
  return null;
}

/** The condition of an `if`, without its parentheses. */
function condition(ifNode: Raw): Raw | null {
  const c = ifNode.childForFieldName('condition');
  return c?.type === 'parenthesized_expression' ? c.namedChildren[0] ?? null : c;
}

/**
 * The line a function's held-value check ends on.
 *
 * @param fn - A TypeScript-family function node.
 * @returns The line of the check's end, or null when the function has none.
 */
export function tsHeldValueLine(fn: ASTNode): number | null {
  const body = getRawNode(fn).childForFieldName('body');
  if (body?.type !== 'statement_block') return null;
  const held = new Set<string>();
  for (const statement of body.namedChildren) {
    if (!statement) continue;
    const name = heldName(statement);
    if (name) {
      held.add(name);
      continue;
    }
    if (statement.type !== 'if_statement' || statement.childForFieldName('alternative')) continue;
    const test = condition(statement);
    const ret = returns(statement.childForFieldName('consequence'));
    if (!test || !ret) continue;
    const checksHeld = [...held].some((name) => mentions(test, name) && mentions(ret, name));
    if (checksHeld || lookupMethod(test) === 'has') return statement.endPosition.row + 1;
  }
  return null;
}
