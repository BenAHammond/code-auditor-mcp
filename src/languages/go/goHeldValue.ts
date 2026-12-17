/**
 * A Go function that answers from a value it already holds before doing the
 * work: `if v, ok := s.cache.Get(id); ok { return v }`, or `s.byID[id]`.
 * What follows runs only on a miss.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

type Raw = ReturnType<typeof getRawNode>;

/** The names on the left of a `:=` or `=`, and its right side's text. */
function assignment(node: Raw | null | undefined): { names: string[]; value: Raw | null } | null {
  if (node?.type !== 'short_var_declaration' && node?.type !== 'assignment_statement') return null;
  const names = (node.childForFieldName('left')?.namedChildren ?? []).map((n) => n?.text ?? '');
  return { names, value: node.childForFieldName('right')?.namedChildren[0] ?? null };
}

/** Does any identifier under `node` carry one of `names`? */
function mentions(node: Raw, names: ReadonlySet<string>): boolean {
  if (node.type === 'identifier' && names.has(node.text)) return true;
  return node.namedChildren.some((c) => c !== null && mentions(c, names));
}

/** Does this block return `value`, or a name it binds from it (`u, ok := value.(*User)`)? */
function returnsValue(block: Raw, value: string): boolean {
  const names = new Set([value]);
  let returned = false;
  const visit = (node: Raw): void => {
    if (returned || node.type === 'func_literal') return;
    const bound = assignment(node);
    if (bound?.value && mentions(bound.value, names)) names.add(bound.names[0]);
    if (node.type === 'return_statement' && mentions(node, names)) returned = true;
    for (const child of node.namedChildren) if (child) visit(child);
  };
  visit(block);
  return returned;
}

/**
 * Find where a function's miss path starts.
 *
 * @param fn - A Go function or method declaration.
 * @returns The last line of the first `if` that returns a found value (a
 *   lookup giving `value, ok`, tested by `ok` alone), or null without one.
 */
export function goHeldValueLine(fn: ASTNode): number | null {
  const visit = (node: Raw): number | null => {
    if (node.type === 'func_literal') return null;
    if (node.type === 'if_statement') {
      const lookup = assignment(node.childForFieldName('initializer') ?? node.previousNamedSibling);
      const block = node.childForFieldName('consequence');
      const isLookup = lookup?.value?.type === 'index_expression' || lookup?.value?.type === 'call_expression';
      if (lookup && isLookup && lookup.names.length === 2 && block
        && node.childForFieldName('condition')?.text === lookup.names[1] && returnsValue(block, lookup.names[0])) {
        return block.endPosition.row + 1;
      }
    }
    for (const child of node.namedChildren) {
      const found = child && visit(child);
      if (found) return found;
    }
    return null;
  };
  const body = getRawNode(fn).childForFieldName('body');
  return body ? visit(body) : null;
}
