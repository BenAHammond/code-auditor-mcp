/**
 * Go goroutine races: a `go func() { … }()` literal that writes a variable it
 * captured from the launching function, with nothing ordering those writes.
 *
 * A write is unordered when the goroutine takes no lock and makes no atomic
 * call, and either
 *   - the launch sits in a loop, so several goroutines write the variable at
 *     once (a `sync.WaitGroup` orders them against the parent, not each other),
 *   - or the launching function never waits for it: no `Wait`, no channel send
 *     or receive, so the parent's own reads and writes run alongside.
 *
 * A launch of a named function (`go s.refresh(ctx)`) copies its arguments and
 * is not, by itself, a race; neither is a fire-and-forget literal that writes
 * nothing it captured.
 */

import type { ASTNode } from '../languages/types.js';
import { getNodeText, getFieldNode } from '../languages/adapterBridge.js';

/**
 * Depth-first walk whose visitor returns `false` to skip a node's children.
 *
 * @param node - Where to start.
 * @param visit - Called per node with the number of `for` loops above it
 *   (counted from `node`); `false` skips the node's subtree.
 * @param loops - Loops above `node` (internal).
 */
function walk(node: ASTNode, visit: (n: ASTNode, loops: number) => boolean | void, loops = 0): void {
  if (visit(node, loops) === false) return;
  const inner = node.type === 'for_statement' ? loops + 1 : loops;
  for (const c of node.children ?? []) walk(c, visit, inner);
}

/** One unordered write to a captured variable inside a goroutine literal. */
export interface GoroutineRace {
  /** The captured variable's name. */
  name: string;
  /** 1-based line of the `go` statement. */
  line: number;
}

/** Method names that take a lock. */
const LOCK_METHODS = new Set(['Lock', 'RLock']);

/** Method names and operators by which a parent waits for a goroutine. */
const WAIT_METHODS = new Set(['Wait']);

/**
 * The names a function or literal declares: parameters, `:=`, `var`, and
 * `range` bindings, anywhere in its body (a coarse scope: shadowing inside a
 * nested block is read as declaring the name for the whole unit).
 *
 * @param unit - A `function_declaration`, `method_declaration` or `func_literal`.
 * @param source - The file's source text.
 * @param stopAt - A nested literal whose declarations belong to it, not to `unit`.
 * @returns The declared names.
 */
function declaredNames(unit: ASTNode, source: string, stopAt?: ASTNode): Set<string> {
  const names = new Set<string>();
  const addIdentifiers = (n: ASTNode | null | undefined): void => {
    if (!n) return;
    if (n.type === 'identifier') {
      names.add(getNodeText(n, source));
      return;
    }
    for (const c of n.children ?? []) if (c.type === 'identifier') names.add(getNodeText(c, source));
  };
  walk(unit, (n) => {
    if (n === stopAt) return false;
    if (n.type === 'parameter_declaration' || n.type === 'variadic_parameter_declaration') {
      for (const c of n.children ?? []) if (c.type === 'identifier') names.add(getNodeText(c, source));
    } else if (n.type === 'short_var_declaration' || n.type === 'range_clause') {
      addIdentifiers(getFieldNode(n, 'left'));
    } else if (n.type === 'var_spec') {
      for (const c of n.children ?? []) if (c.type === 'identifier') names.add(getNodeText(c, source));
    }
  });
  return names;
}

/** The variable an assignment target writes: `x`, `x[k]`, `x.f`, `*x` → `x`. */
function writtenRoot(target: ASTNode, source: string): string | null {
  let n: ASTNode | undefined = target;
  while (n) {
    if (n.type === 'identifier') return getNodeText(n, source);
    if (n.type === 'index_expression' || n.type === 'selector_expression'
      || n.type === 'parenthesized_expression' || n.type === 'unary_expression') {
      n = n.children?.find((c) => c.type !== '(' && c.type !== '*' && c.type !== '&');
      continue;
    }
    return null;
  }
  return null;
}

/** Every variable a literal's body writes (assignment, `++`, `--`). */
function writtenNames(body: ASTNode, source: string): string[] {
  const out: string[] = [];
  walk(body, (n) => {
    if (n.type === 'func_literal') return false; // a nested literal is its own unit
    if (n.type === 'assignment_statement') {
      for (const t of getFieldNode(n, 'left')?.children ?? []) {
        const root = writtenRoot(t, source);
        if (root) out.push(root);
      }
    } else if (n.type === 'inc_statement' || n.type === 'dec_statement') {
      const root = n.children?.[0] ? writtenRoot(n.children[0], source) : null;
      if (root) out.push(root);
    }
  });
  return out;
}

/** True when a body calls a method named in `methods`, or `atomic.*`. */
function callsAny(body: ASTNode, source: string, methods: ReadonlySet<string>, atomic: boolean): boolean {
  let found = false;
  walk(body, (n) => {
    if (found) return false;
    if (n.type !== 'selector_expression') return;
    const field = n.children?.find((c) => c.type === 'field_identifier');
    if (field && methods.has(getNodeText(field, source))) found = true;
    const operand = n.children?.[0];
    if (atomic && operand?.type === 'identifier' && getNodeText(operand, source) === 'atomic') found = true;
  });
  return found;
}

/** True when a body sends on or receives from a channel. */
function usesChannel(body: ASTNode, source: string): boolean {
  let found = false;
  walk(body, (n) => {
    if (found) return false;
    if (n.type === 'send_statement') found = true;
    else if (n.type === 'unary_expression' && getNodeText(n, source).trimStart().startsWith('<-')) found = true;
  });
  return found;
}

/**
 * Find the unordered captured writes in one Go function.
 *
 * @param unit - The function or method declaration.
 * @param body - Its body block.
 * @param source - The file's source text.
 * @returns One race per (goroutine, captured variable) written without order.
 */
export function goroutineRaces(unit: ASTNode, body: ASTNode, source: string): GoroutineRace[] {
  const races: GoroutineRace[] = [];
  let parentWaits: boolean | undefined;
  walk(body, (n, loops) => {
    if (n.type !== 'go_statement') return;
    const call = n.children?.find((c) => c.type === 'call_expression');
    const literal = call ? getFieldNode(call, 'function') : undefined;
    if (literal?.type !== 'func_literal') return false;
    const litBody = getFieldNode(literal, 'body');
    if (!litBody) return false;
    if (callsAny(litBody, source, LOCK_METHODS, true)) return false;
    const looped = loops > 0;
    parentWaits ??= callsAny(body, source, WAIT_METHODS, false) || usesChannel(body, source);
    if (!looped && parentWaits) return false;
    const outer = declaredNames(unit, source, literal);
    const own = declaredNames(literal, source);
    const seen = new Set<string>();
    for (const name of writtenNames(litBody, source)) {
      if (name === '_' || own.has(name) || !outer.has(name) || seen.has(name)) continue;
      seen.add(name);
      races.push({ name, line: n.location.start.line });
    }
    return false;
  });
  return races;
}
