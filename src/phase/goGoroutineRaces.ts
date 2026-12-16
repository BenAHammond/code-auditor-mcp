/**
 * Go goroutine races: a `go func() { … }()` literal that writes a variable it
 * captured from the launching function, with nothing ordering those writes.
 *
 * Writing a slice element indexed by a per-goroutine name (`rows[i] = …`,
 * with `i` the range variable or a literal parameter) touches a disjoint
 * element and is the standard fan-out, not a race. A map is the exception:
 * concurrent map writes race even under distinct keys, so an indexed write
 * counts when the variable is declared as a map.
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
  /** 1-based line of the write — the line to fix. */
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

/** One write: the variable it lands in, and the index it was written
 *  through when the target is `x[k]…` with a plain-name `k`. */
interface Write { root: string; index?: string; line?: number }

/** The variable an assignment target writes: `x`, `x[k]`, `x.f`, `*x` → `x`,
 *  with the outermost plain-name index on the way (`x[i].f` → `i`). */
function writtenRoot(target: ASTNode, source: string): Write | null {
  let n: ASTNode | undefined = target;
  let index: string | undefined;
  while (n) {
    if (n.type === 'identifier') return { root: getNodeText(n, source), index };
    if (n.type === 'index_expression') {
      const idx = getFieldNode(n, 'index');
      index = idx?.type === 'identifier' ? getNodeText(idx, source) : undefined;
      n = getFieldNode(n, 'operand');
      continue;
    }
    if (n.type === 'index_expression' || n.type === 'selector_expression'
      || n.type === 'parenthesized_expression' || n.type === 'unary_expression') {
      n = n.children?.find((c) => c.type !== '(' && c.type !== '*' && c.type !== '&');
      continue;
    }
    return null;
  }
  return null;
}

/** Every write a literal's body makes (assignment, `++`, `--`). */
function writes(body: ASTNode, source: string): Write[] {
  const out: Write[] = [];
  walk(body, (n) => {
    if (n.type === 'func_literal') return false; // a nested literal is its own unit
    if (n.type === 'assignment_statement') {
      for (const t of getFieldNode(n, 'left')?.children ?? []) {
        const root = writtenRoot(t, source);
        if (root) out.push({ ...root, line: n.location.start.line });
      }
    } else if (n.type === 'inc_statement' || n.type === 'dec_statement') {
      const root = n.children?.[0] ? writtenRoot(n.children[0], source) : null;
      if (root) out.push({ ...root, line: n.location.start.line });
    }
  });
  return out;
}

/** The names a function declares as maps: `make(map[K]V)`, `map[K]V{…}`,
 *  or `var m map[K]V`. */
function mapNames(unit: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  const isMapValue = (v: ASTNode | undefined): boolean => {
    if (!v) return false;
    if (v.type === 'composite_literal') return getFieldNode(v, 'type')?.type === 'map_type';
    if (v.type !== 'call_expression') return false;
    const fn = getFieldNode(v, 'function');
    const first = getFieldNode(v, 'arguments')?.children?.find((c) => c.type !== '(' && c.type !== ',' && c.type !== ')');
    return fn?.type === 'identifier' && getNodeText(fn, source) === 'make' && first?.type === 'map_type';
  };
  walk(unit, (n) => {
    if (n.type === 'short_var_declaration' || n.type === 'assignment_statement') {
      const left = getFieldNode(n, 'left')?.children?.filter((c) => c.type !== ',') ?? [];
      const right = getFieldNode(n, 'right')?.children?.filter((c) => c.type !== ',') ?? [];
      left.forEach((l, i) => { if (l.type === 'identifier' && isMapValue(right[i])) names.add(getNodeText(l, source)); });
    } else if (n.type === 'var_spec') {
      const declared = (n.children ?? []).filter((c) => c.type === 'identifier');
      const typed = getFieldNode(n, 'type')?.type === 'map_type';
      const values = getFieldNode(n, 'value')?.children?.filter((c) => c.type !== ',') ?? [];
      declared.forEach((d, i) => { if (typed || isMapValue(values[i])) names.add(getNodeText(d, source)); });
    }
  });
  return names;
}

/** The names bound per iteration by a `for` clause or `range` in `unit`. */
function loopBoundNames(unit: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  walk(unit, (n) => {
    if (n.type !== 'range_clause' && n.type !== 'for_clause') return;
    const left = n.type === 'range_clause' ? getFieldNode(n, 'left') : getFieldNode(n, 'initializer');
    walk(left ?? n, (c) => {
      if (c.type === 'identifier') names.add(getNodeText(c, source));
      if (c.type === 'expression_list' || c.type === 'short_var_declaration' || c === left) return;
      return false;
    });
  });
  return names;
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
  let maps: Set<string> | undefined;
  let perIteration: Set<string> | undefined;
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
    maps ??= mapNames(unit, source);
    perIteration ??= loopBoundNames(unit, source);
    const seen = new Set<string>();
    for (const { root, index, line } of writes(litBody, source)) {
      if (root === '_' || own.has(root) || !outer.has(root) || seen.has(root)) continue;
      // Each goroutine's own element of a slice: disjoint, not shared.
      if (index && (own.has(index) || perIteration.has(index)) && !maps.has(root)) continue;
      seen.add(root);
      races.push({ name: root, line: line ?? n.location.start.line });
    }
    return false;
  });
  return races;
}
