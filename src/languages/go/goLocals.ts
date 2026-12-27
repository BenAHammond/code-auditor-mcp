/**
 * The parameters and locals whose type a Go function's own code proves:
 * `t *timed` declares it, `t := &timed{…}` and `var t timed` build it, and
 * `t := newTimed(…)` holds a function's first result (typed later from that
 * function's declared result). Anything else proves nothing and is left out.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { GoLocalType } from '../../facts/functionIndex.js';

/** The tree-sitter node shape this reads (a raw node). */
interface RawNode {
  readonly type: string;
  readonly text: string;
  readonly namedChildren: readonly (RawNode | null)[];
  childForFieldName(name: string): RawNode | null;
}

/** The names a parameter or var declaration lists (`a, b int` → a, b). */
function declaredNames(declaration: RawNode): string[] {
  return declaration.namedChildren.filter((c): c is RawNode => c?.type === 'identifier').map((c) => c.text);
}

/**
 * The type an expression's value provably has, if its own text shows it.
 * @param expr - The right-hand side of a declaration.
 * @returns The type or the constructor it comes from, or null.
 */
function valueType(expr: RawNode): GoLocalType | null {
  if (expr.type === 'composite_literal') {
    const type = expr.childForFieldName('type')?.text;
    return type ? { type } : null;
  }
  if (expr.type === 'unary_expression' && expr.text.startsWith('&')) {
    const operand = expr.childForFieldName('operand');
    const type = operand?.type === 'composite_literal' ? operand.childForFieldName('type')?.text : undefined;
    return type ? { type: `*${type}` } : null;
  }
  if (expr.type === 'call_expression') {
    const fn = expr.childForFieldName('function');
    if (fn?.text === 'new') {
      const arg = expr.childForFieldName('arguments')?.namedChildren[0];
      return arg ? { type: `*${arg.text}` } : null;
    }
    if (fn?.type === 'identifier' || (fn?.type === 'selector_expression' && fn.childForFieldName('operand')?.type === 'identifier')) {
      return { from: fn.text };
    }
  }
  return null;
}

/**
 * Read a Go function's provably typed parameters and locals.
 *
 * @param node - A Go function or method declaration.
 * @returns Name → type, or null when none is provable.
 */
export function goLocals(node: ASTNode): Record<string, GoLocalType> | null {
  const raw: RawNode = getRawNode(node);
  const found = new Map<string, GoLocalType | null>();
  const bind = (name: string, local: GoLocalType | null): void => {
    if (name === '_') return;
    if (!found.has(name)) found.set(name, local);
    else if (JSON.stringify(found.get(name)) !== JSON.stringify(local)) found.set(name, null);
  };

  for (const declaration of raw.childForFieldName('parameters')?.namedChildren ?? []) {
    if (declaration?.type !== 'parameter_declaration') continue;
    const type = declaration.childForFieldName('type')?.text;
    for (const name of declaredNames(declaration)) bind(name, type ? { type } : null);
  }

  const walk = (__n: RawNode): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [RawNode][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [RawNode];
      const __next: [RawNode][] = [];
      const __queue = (q0: RawNode): void => { __next.push([q0]); };
      ((): void => {
        if (n.type === 'func_literal') return; // a closure's locals are its own
        if (n.type === 'short_var_declaration') {
          const left = (n.childForFieldName('left')?.namedChildren ?? []).filter((c): c is RawNode => c !== null);
          const right = (n.childForFieldName('right')?.namedChildren ?? []).filter((c): c is RawNode => c !== null);
          left.forEach((id, i) => {
            if (id.type !== 'identifier') return;
            // `a, b := x, y` pairs by position; `t, err := newT()` gives t the first result.
            const expr = right.length === left.length ? right[i] : i === 0 && right.length === 1 ? right[0] : undefined;
            bind(id.text, expr ? valueType(expr) : null);
          });
        } else if (n.type === 'range_clause' && /^[^=]*:=/.test(n.text)) {
          // `for k, v := range xs` declares k and v; their types come from xs,
          // which this does not read, so they shadow any outer name unproven.
          for (const id of n.childForFieldName('left')?.namedChildren ?? []) if (id?.type === 'identifier') bind(id.text, null);
        } else if (n.type === 'type_switch_statement') {
          // `switch v := x.(type)` declares v with a different type in each case.
          for (const id of n.childForFieldName('alias')?.namedChildren ?? []) if (id?.type === 'identifier') bind(id.text, null);
        } else if (n.type === 'var_spec') {
          const type = n.childForFieldName('type')?.text;
          const values = n.childForFieldName('value')?.namedChildren ?? [];
          declaredNames(n).forEach((name, i) => {
            const value = values[i];
            bind(name, type ? { type } : value ? valueType(value) : null);
          });
        }
        for (const child of n.namedChildren) if (child) __queue(child);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  const body = raw.childForFieldName('body');
  if (body) walk(body);

  const proven = [...found].filter((entry): entry is [string, GoLocalType] => entry[1] !== null);
  return proven.length > 0 ? Object.fromEntries(proven) : null;
}
